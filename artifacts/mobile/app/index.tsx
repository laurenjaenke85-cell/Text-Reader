/**
 * ReadAloud — app/index.tsx
 *
 * A single-screen accessibility app for blind users.
 * Opens directly into a full-screen camera view.
 *
 * BUTTONS
 * ───────
 * 1. "Capture and read text"   — one-shot capture → OCR → speak
 * 2. "Repeat"                  — re-speaks the last OCR result
 * 3. "Start / Stop continuous reading" — continuously watches the camera,
 *    detects when a page settles after being turned, then auto-captures + reads
 *
 * SETUP
 * ─────
 * Replace API_KEY with your OCR.space key (free at https://ocr.space/ocrapi).
 * Adjust MOTION_THRESHOLD and SETTLE_DELAY_MS to suit your environment.
 */

// ═══════════════════════════════════════════════════════════════════════════════
// TUNABLE CONSTANTS — edit these to change app behaviour without touching logic
// ═══════════════════════════════════════════════════════════════════════════════

/** Your OCR.space API key. Get a free key at https://ocr.space/ocrapi */
const API_KEY = "K88725273488957";

/**
 * Motion sensitivity for continuous reading mode.
 *
 * Every 500 ms the app takes a tiny (20×20) preview photo and computes a
 * "fingerprint" of the frame by sampling ~50 character codes from the image's
 * base64 data and averaging the absolute difference per position vs the
 * previous frame.
 *
 * • Higher value → less sensitive (ignores small changes like lighting flicker)
 * • Lower value  → more sensitive (reacts to even small movements)
 *
 * Good starting range: 5 – 20. Default: 10.
 */
const MOTION_THRESHOLD = 10;

/**
 * How long (in ms) the scene must stay still before continuous reading
 * treats it as a settled page and fires an OCR capture.
 *
 * • Increase if OCR fires too eagerly while pages are still turning
 * • Decrease if there's too long a delay after a page turn
 *
 * Default: 700 ms.
 */
const SETTLE_DELAY_MS = 700;

/**
 * How often (in ms) continuous reading samples the camera for motion.
 * Shorter = more responsive but uses more CPU/battery.
 * Default: 500 ms.
 */
const POLL_INTERVAL_MS = 500;

/**
 * Number of leading characters compared when deciding whether two OCR
 * results are "the same page" (to avoid re-reading unchanged text).
 * Default: 60.
 */
const DEDUP_PREFIX_LENGTH = 60;

// ═══════════════════════════════════════════════════════════════════════════════
// IMPORTS
// ═══════════════════════════════════════════════════════════════════════════════

import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  AccessibilityInfo,
  ActivityIndicator,
  Platform,
  StatusBar,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from "react-native";
import { CameraView, useCameraPermissions } from "expo-camera";
import * as FileSystem from "expo-file-system";
import * as ImageManipulator from "expo-image-manipulator";
import * as Speech from "expo-speech";
import { useSafeAreaInsets } from "react-native-safe-area-context";

// ═══════════════════════════════════════════════════════════════════════════════
// COMPONENT
// ═══════════════════════════════════════════════════════════════════════════════

export default function ReadAloud() {
  // ── Permissions ─────────────────────────────────────────────────────────────
  const [permission, requestPermission] = useCameraPermissions();

  // ── Core refs ────────────────────────────────────────────────────────────────
  /** Direct reference to the CameraView so we can call takePictureAsync() */
  const cameraRef = useRef<CameraView>(null);

  // ── UI state ─────────────────────────────────────────────────────────────────
  const insets = useSafeAreaInsets();
  const [isLoading, setIsLoading]       = useState(false);  // OCR in progress
  const [lastText, setLastText]         = useState<string | null>(null);
  const [isContinuous, setIsContinuous] = useState(false);  // continuous mode on/off

  // ── Continuous-mode refs (never stale inside the interval closure) ───────────

  /** Mirror of isContinuous for reading inside setInterval without stale closure */
  const isContinuousRef   = useRef(false);

  /** setInterval handle — cleared when continuous mode stops */
  const intervalRef       = useRef<ReturnType<typeof setInterval> | null>(null);

  /** setTimeout handle for the settle delay — cleared on motion detected */
  const settleTimerRef    = useRef<ReturnType<typeof setTimeout> | null>(null);

  /** Sampled fingerprint of the previous preview frame (for motion comparison) */
  const prevSamplesRef    = useRef<number[] | null>(null);

  /** Whether the scene was moving during the last poll tick */
  const isMovingRef       = useRef(false);

  /**
   * Guards against overlapping ticks.
   * If a tick is already in progress when the interval fires, we skip it.
   */
  const isTickRunningRef  = useRef(false);

  /**
   * Guards against a new full OCR capture starting while one is already running.
   * Separate from isTickRunningRef so preview ticks can still happen.
   */
  const isOcrRunningRef   = useRef(false);

  /**
   * The last text that was spoken in continuous mode.
   * Stored as a ref (not state) so it's readable inside the settle timer without
   * needing a stale-closure workaround.
   */
  const lastSpokenTextRef = useRef<string | null>(null);

  // Keep lastSpokenTextRef in sync with lastText state whenever it changes via
  // manual capture (so Repeat and continuous mode share the same "last text").
  useEffect(() => {
    lastSpokenTextRef.current = lastText;
  }, [lastText]);

  // ═════════════════════════════════════════════════════════════════════════════
  // SHARED HELPERS
  // ═════════════════════════════════════════════════════════════════════════════

  /**
   * Speak text aloud using the device TTS engine.
   * Stops any current speech first so utterances never overlap.
   */
  const speak = useCallback((text: string) => {
    Speech.stop();
    Speech.speak(text, { language: "en-US" });
  }, []);

  /**
   * Post an immediate announcement to VoiceOver / TalkBack.
   * This speaks right away, before any async work begins.
   */
  const announceForVoiceOver = useCallback((message: string) => {
    AccessibilityInfo.announceForAccessibility(message);
  }, []);

  /**
   * Send a base64-encoded JPEG image to OCR.space and return the extracted text,
   * or null if no text was found or the request failed.
   *
   * This is used by both the manual capture button and continuous reading mode.
   */
  const runOcr = useCallback(async (base64: string): Promise<string | null> => {
    try {
      const formData = new FormData();
      formData.append("apikey", API_KEY);
      formData.append("base64Image", `data:image/jpeg;base64,${base64}`);
      formData.append("language", "eng");
      formData.append("isOverlayRequired", "false");

      const response = await fetch("https://api.ocr.space/parse/image", {
        method: "POST",
        body: formData,
      });

      if (!response.ok) throw new Error(`OCR service error: ${response.status}`);

      const data = await response.json();
      const text: string = data?.ParsedResults?.[0]?.ParsedText?.trim() ?? "";
      return text || null;
    } catch {
      return null;
    }
  }, []);

  /**
   * Safely delete a temporary file from disk.
   * idempotent: true means it won't throw if the file is already gone.
   */
  const deleteTempFile = useCallback(async (uri: string) => {
    try {
      await FileSystem.deleteAsync(uri, { idempotent: true });
    } catch {
      // Ignore — worst case the OS cleans it up later
    }
  }, []);

  // ═════════════════════════════════════════════════════════════════════════════
  // MANUAL CAPTURE (button 1)
  // ═════════════════════════════════════════════════════════════════════════════

  /**
   * Tap "Capture and read text":
   *  1. Announce "Reading image…" so VoiceOver speaks it immediately.
   *  2. Take a full-quality photo.
   *  3. POST to OCR.space.
   *  4. Speak whatever text comes back, or the fallback phrase.
   */
  const captureAndRead = useCallback(async () => {
    if (!cameraRef.current || isLoading || isContinuous) return;

    setIsLoading(true);
    announceForVoiceOver("Reading image…");

    try {
      const photo = await cameraRef.current.takePictureAsync({
        base64: true,
        quality: 0.7,
        skipProcessing: true,
      });

      // Clean up the temp file right away — we only need the base64
      if (photo?.uri) await deleteTempFile(photo.uri);

      if (!photo?.base64) throw new Error("Camera returned no image data");

      const text = await runOcr(photo.base64);

      if (!text) {
        const fallback = "No text found, please try again";
        setLastText(fallback);
        speak(fallback);
        return;
      }

      setLastText(text);
      speak(text);
    } catch {
      const fallback = "No text found, please try again";
      setLastText(fallback);
      speak(fallback);
    } finally {
      setIsLoading(false);
    }
  }, [isLoading, isContinuous, speak, announceForVoiceOver, runOcr, deleteTempFile]);

  // ═════════════════════════════════════════════════════════════════════════════
  // REPEAT (button 2)
  // ═════════════════════════════════════════════════════════════════════════════

  /** Re-reads the last OCR result without taking a new photo. */
  const repeatLast = useCallback(() => {
    if (lastText) {
      speak(lastText);
    } else {
      speak("Nothing to repeat yet. Capture an image first.");
    }
  }, [lastText, speak]);

  // ═════════════════════════════════════════════════════════════════════════════
  // CONTINUOUS READING — BRIGHTNESS / MOTION HELPERS
  // ═════════════════════════════════════════════════════════════════════════════

  /**
   * Build a fingerprint array from a base64 image string.
   *
   * How it works:
   *   We sample ~50 evenly-spaced characters from the base64 data (skipping
   *   the fixed JPEG header bytes at the start) and record each one's ASCII
   *   code. When the camera scene changes, the compressed JPEG data changes,
   *   so the sampled values shift — giving us a frame-to-frame difference we
   *   can compare against MOTION_THRESHOLD.
   *
   *   This does NOT decode the image; it uses the raw encoded data as a proxy
   *   for image content. It's fast, allocation-cheap, and correct enough for
   *   detecting large scene changes (like a page turn).
   */
  const sampleBase64 = useCallback((b64: string): number[] => {
    const SAMPLE_COUNT = 50;
    // Skip the first ~100 chars — those are the fixed JPEG header, always the
    // same regardless of scene content, and would dilute the comparison.
    const startOffset = Math.min(100, Math.floor(b64.length * 0.1));
    const usable = b64.length - startOffset;
    if (usable <= 0) return [];

    const step = Math.max(1, Math.floor(usable / SAMPLE_COUNT));
    const samples: number[] = [];
    for (let i = startOffset; i < b64.length; i += step) {
      samples.push(b64.charCodeAt(i));
    }
    return samples;
  }, []);

  /**
   * Compare two fingerprint arrays and return the average absolute difference
   * per sample position. Returns 0 if either array is empty.
   *
   * Result > MOTION_THRESHOLD  →  scene is moving / changing
   * Result ≤ MOTION_THRESHOLD  →  scene is still / stable
   */
  const computeDifference = useCallback(
    (a: number[], b: number[]): number => {
      const len = Math.min(a.length, b.length);
      if (len === 0) return 0;
      let total = 0;
      for (let i = 0; i < len; i++) {
        total += Math.abs(a[i] - b[i]);
      }
      return total / len;
    },
    []
  );

  // ═════════════════════════════════════════════════════════════════════════════
  // CONTINUOUS READING — SETTLE ACTION
  // ═════════════════════════════════════════════════════════════════════════════

  /**
   * Called automatically after SETTLE_DELAY_MS of stillness.
   * Takes a full-quality photo, runs OCR, and speaks the result if it's new.
   */
  const settleAction = useCallback(async () => {
    // Guard: don't start a new capture if one is already running
    if (isOcrRunningRef.current || !isContinuousRef.current) return;
    if (!cameraRef.current) return;

    isOcrRunningRef.current = true;
    setIsLoading(true);

    try {
      // Full-quality capture for best OCR accuracy
      const photo = await cameraRef.current.takePictureAsync({
        base64: true,
        quality: 0.7,
        skipProcessing: true,
      });

      if (photo?.uri) await deleteTempFile(photo.uri);
      if (!photo?.base64) return;

      const text = await runOcr(photo.base64);

      if (!text) return; // No text — stay quiet; don't interrupt with "no text found"

      // Check if this is the same page we already read.
      // Compare the first DEDUP_PREFIX_LENGTH characters of the new text to the
      // last text that was spoken. If they match closely, skip silently.
      const newPrefix  = text.slice(0, DEDUP_PREFIX_LENGTH).trim();
      const lastPrefix = (lastSpokenTextRef.current ?? "")
        .slice(0, DEDUP_PREFIX_LENGTH)
        .trim();

      if (newPrefix && newPrefix === lastPrefix) {
        // Same page — skip without speaking
        return;
      }

      // Different text → speak it and save it
      lastSpokenTextRef.current = text;
      setLastText(text);
      speak(text);
    } finally {
      isOcrRunningRef.current = false;
      setIsLoading(false);
    }
  }, [speak, runOcr, deleteTempFile]);

  // ═════════════════════════════════════════════════════════════════════════════
  // CONTINUOUS READING — POLL TICK (runs every POLL_INTERVAL_MS)
  // ═════════════════════════════════════════════════════════════════════════════

  /**
   * One motion-detection tick. Runs every POLL_INTERVAL_MS milliseconds.
   *
   * Step-by-step:
   *  1. Guard against overlapping ticks and bail if mode was stopped.
   *  2. Take a low-quality preview photo (quality 0.1).
   *  3. Resize it to 20×20 px with expo-image-manipulator.
   *  4. Delete both temp files (preview + resized) immediately.
   *  5. Compute a fingerprint from the resized image's base64.
   *  6. Compare to the previous fingerprint using computeDifference().
   *  7. If difference > MOTION_THRESHOLD → scene is MOVING.
   *       Cancel any pending settle timer (page is still turning).
   *  8. If difference ≤ MOTION_THRESHOLD → scene is STILL.
   *       If it just transitioned from MOVING → start a SETTLE_DELAY_MS timer.
   *       When the timer fires, settleAction() runs the full OCR.
   *  9. Store the current fingerprint for next tick.
   */
  const continuousTick = useCallback(async () => {
    // Skip if a previous tick is still running, or if OCR is active, or mode off
    if (isTickRunningRef.current) return;
    if (isOcrRunningRef.current) return;
    if (!isContinuousRef.current) return;
    if (!cameraRef.current) return;

    isTickRunningRef.current = true;

    try {
      // ── Step 1: Take a quick, tiny preview photo ───────────────────────────
      const preview = await cameraRef.current.takePictureAsync({
        base64: false,       // we only need the URI to pass to ImageManipulator
        quality: 0.1,        // very low quality → fast capture, small file
        skipProcessing: true,
      });

      if (!preview?.uri) return;

      // ── Step 2: Resize to 20×20 and get base64 ────────────────────────────
      //  A 20×20 thumbnail carries enough information to detect large scene
      //  changes (like a page turn) while being tiny to process.
      const thumb = await ImageManipulator.manipulateAsync(
        preview.uri,
        [{ resize: { width: 20, height: 20 } }],
        {
          base64: true,
          format: ImageManipulator.SaveFormat.JPEG,
          compress: 0.1,
        }
      );

      // ── Step 3: Delete both temp files immediately ─────────────────────────
      //  We must clean these up ourselves — expo-camera and expo-image-manipulator
      //  both leave files on disk and never delete them automatically.
      await deleteTempFile(preview.uri);
      await deleteTempFile(thumb.uri);

      const thumbBase64 = thumb.base64 ?? "";
      if (!thumbBase64) return;

      // ── Step 4: Fingerprint the frame ─────────────────────────────────────
      const currentSamples = sampleBase64(thumbBase64);

      // First tick — no previous frame to compare against; just store and return
      if (!prevSamplesRef.current) {
        prevSamplesRef.current = currentSamples;
        return;
      }

      // ── Step 5: Compute motion ────────────────────────────────────────────
      const diff = computeDifference(prevSamplesRef.current, currentSamples);
      const isMoving = diff > MOTION_THRESHOLD;

      if (isMoving) {
        // ── Scene is MOVING ─────────────────────────────────────────────────
        // Cancel any pending settle timer — the page is still in motion.
        if (settleTimerRef.current !== null) {
          clearTimeout(settleTimerRef.current);
          settleTimerRef.current = null;
        }
        isMovingRef.current = true;
      } else {
        // ── Scene is STILL ──────────────────────────────────────────────────
        if (isMovingRef.current) {
          // Just transitioned from MOVING → STILL.
          // Start the settle timer. If the scene stays still for SETTLE_DELAY_MS,
          // we treat it as a page that has fully turned and settled.
          settleTimerRef.current = setTimeout(() => {
            settleTimerRef.current = null;
            settleAction();
          }, SETTLE_DELAY_MS);
        }
        // If it was already still, do nothing — we're waiting for the timer.
        isMovingRef.current = false;
      }

      // ── Step 6: Store current frame for next tick ─────────────────────────
      prevSamplesRef.current = currentSamples;
    } catch {
      // Swallow errors silently — a missed tick is harmless
    } finally {
      isTickRunningRef.current = false;
    }
  }, [sampleBase64, computeDifference, settleAction, deleteTempFile]);

  // ═════════════════════════════════════════════════════════════════════════════
  // CONTINUOUS READING — START / STOP
  // ═════════════════════════════════════════════════════════════════════════════

  /** Start continuous reading mode. */
  const startContinuous = useCallback(() => {
    // Reset all motion-detection state for a fresh run
    prevSamplesRef.current   = null;
    isMovingRef.current      = false;
    isTickRunningRef.current = false;
    isOcrRunningRef.current  = false;

    // Clear any leftover timers from a previous session
    if (settleTimerRef.current !== null) {
      clearTimeout(settleTimerRef.current);
      settleTimerRef.current = null;
    }

    isContinuousRef.current = true;
    setIsContinuous(true);

    speak("Continuous reading started");

    // Kick off the polling loop
    intervalRef.current = setInterval(continuousTick, POLL_INTERVAL_MS);
  }, [speak, continuousTick]);

  /** Stop continuous reading mode and tear everything down. */
  const stopContinuous = useCallback(() => {
    isContinuousRef.current = false;
    setIsContinuous(false);
    setIsLoading(false);

    // Stop the polling interval
    if (intervalRef.current !== null) {
      clearInterval(intervalRef.current);
      intervalRef.current = null;
    }

    // Cancel any pending settle timer
    if (settleTimerRef.current !== null) {
      clearTimeout(settleTimerRef.current);
      settleTimerRef.current = null;
    }

    speak("Continuous reading stopped");
  }, [speak]);

  /** Toggle: start if off, stop if on. */
  const toggleContinuous = useCallback(() => {
    if (isContinuousRef.current) {
      stopContinuous();
    } else {
      startContinuous();
    }
  }, [startContinuous, stopContinuous]);

  // Clean up the interval if the component unmounts while continuous mode is on
  useEffect(() => {
    return () => {
      if (intervalRef.current !== null) clearInterval(intervalRef.current);
      if (settleTimerRef.current !== null) clearTimeout(settleTimerRef.current);
    };
  }, []);

  // ═════════════════════════════════════════════════════════════════════════════
  // PERMISSION SCREENS
  // ═════════════════════════════════════════════════════════════════════════════

  if (!permission) {
    return <View style={styles.fill} />;
  }

  if (!permission.granted) {
    return (
      <View
        style={[
          styles.fill,
          styles.center,
          { paddingTop: insets.top + 24, paddingBottom: insets.bottom + 24 },
        ]}
      >
        <Text style={styles.permissionText} accessibilityRole="text">
          Camera access is required to read text from photos.
        </Text>
        <TouchableOpacity
          style={styles.permissionButton}
          onPress={requestPermission}
          accessibilityLabel="Grant camera permission"
          accessibilityHint="Opens the system dialog to allow camera access"
          accessibilityRole="button"
        >
          <Text style={styles.permissionButtonText}>Allow Camera</Text>
        </TouchableOpacity>
      </View>
    );
  }

  // ═════════════════════════════════════════════════════════════════════════════
  // MAIN SCREEN
  // ═════════════════════════════════════════════════════════════════════════════

  return (
    <View style={styles.fill}>
      <StatusBar
        barStyle="light-content"
        translucent
        backgroundColor="transparent"
      />

      {/*
       * Full-screen camera view.
       * accessibilityElementsHidden keeps VoiceOver focused on the buttons below.
       */}
      <CameraView
        ref={cameraRef}
        style={StyleSheet.absoluteFill}
        facing="back"
        accessibilityLabel="Camera viewfinder"
        accessibilityHint="Point at printed text, then activate the Capture button below"
        accessibilityElementsHidden={true}
      />

      {/* ── Controls overlay ─────────────────────────────────────────────── */}
      <View
        style={[
          styles.controlsOverlay,
          {
            paddingBottom:
              Platform.OS === "ios"
                ? insets.bottom + 24
                : insets.bottom + 32,
          },
        ]}
      >
        {/* Status badge — shown while any OCR request is running */}
        {isLoading && (
          <View
            style={styles.loadingBadge}
            accessibilityLiveRegion="polite"
            accessibilityLabel="Reading image, please wait"
          >
            <ActivityIndicator color="#ffffff" size="small" />
            <Text style={styles.loadingText}>Reading…</Text>
          </View>
        )}

        {/* ── Button 1: Capture and read text (manual, one-shot) ─────────── */}
        <TouchableOpacity
          style={[
            styles.captureButton,
            (isLoading || isContinuous) && styles.captureButtonDisabled,
          ]}
          onPress={captureAndRead}
          disabled={isLoading || isContinuous}
          activeOpacity={0.75}
          accessibilityLabel="Capture and read text"
          accessibilityHint="Takes a photo and reads any text found in the image aloud"
          accessibilityRole="button"
          accessibilityState={{
            disabled: isLoading || isContinuous,
            busy: isLoading,
          }}
          testID="capture-button"
        >
          <Text style={styles.captureButtonText}>
            {isLoading && !isContinuous ? "Reading…" : "Capture and read text"}
          </Text>
        </TouchableOpacity>

        {/* ── Button 3: Start / Stop continuous reading ──────────────────── */}
        {/*
         * Placed between Capture and Repeat so it's the second swipe for
         * VoiceOver users moving top-to-bottom through the button stack.
         * Background turns amber when active so sighted helpers can see it.
         */}
        <TouchableOpacity
          style={[
            styles.continuousButton,
            isContinuous && styles.continuousButtonActive,
          ]}
          onPress={toggleContinuous}
          activeOpacity={0.75}
          accessibilityLabel={
            isContinuous
              ? "Stop continuous reading"
              : "Start continuous reading"
          }
          accessibilityHint={
            isContinuous
              ? "Stops watching the camera for page turns"
              : "Watches the camera and automatically reads text when a new page settles into view"
          }
          accessibilityRole="button"
          accessibilityState={{ selected: isContinuous }}
          testID="continuous-button"
        >
          <Text
            style={[
              styles.continuousButtonText,
              isContinuous && styles.continuousButtonTextActive,
            ]}
          >
            {isContinuous
              ? "Stop continuous reading"
              : "Start continuous reading"}
          </Text>
        </TouchableOpacity>

        {/* ── Button 2: Repeat ────────────────────────────────────────────── */}
        <TouchableOpacity
          style={styles.repeatButton}
          onPress={repeatLast}
          activeOpacity={0.75}
          accessibilityLabel="Repeat"
          accessibilityHint="Reads the last captured text aloud again"
          accessibilityRole="button"
          testID="repeat-button"
        >
          <Text style={styles.repeatButtonText}>Repeat</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

// ═════════════════════════════════════════════════════════════════════════════
// STYLES
// ═════════════════════════════════════════════════════════════════════════════

const styles = StyleSheet.create({
  fill: {
    flex: 1,
    backgroundColor: "#000",
  },

  center: {
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 32,
    gap: 24,
  },

  // ── Permission prompt ──────────────────────────────────────────────────────
  permissionText: {
    color: "#ffffff",
    fontSize: 20,
    textAlign: "center",
    lineHeight: 28,
  },
  permissionButton: {
    backgroundColor: "#ffffff",
    borderRadius: 14,
    paddingVertical: 18,
    paddingHorizontal: 40,
  },
  permissionButtonText: {
    color: "#000000",
    fontSize: 18,
    fontWeight: "700",
    textAlign: "center",
  },

  // ── Controls overlay ───────────────────────────────────────────────────────
  controlsOverlay: {
    position: "absolute",
    bottom: 0,
    left: 0,
    right: 0,
    paddingTop: 32,
    paddingHorizontal: 20,
    backgroundColor: "rgba(0,0,0,0.55)",
    alignItems: "center",
    gap: 14,
  },

  // ── Loading badge ──────────────────────────────────────────────────────────
  loadingBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    backgroundColor: "rgba(255,255,255,0.15)",
    borderRadius: 20,
    paddingVertical: 8,
    paddingHorizontal: 16,
  },
  loadingText: {
    color: "#ffffff",
    fontSize: 15,
    fontWeight: "500",
  },

  // ── Capture button (primary, one-shot) ─────────────────────────────────────
  captureButton: {
    width: "100%",
    backgroundColor: "#ffffff",
    borderRadius: 16,
    paddingVertical: 22,
    alignItems: "center",
    justifyContent: "center",
    shadowColor: "#000",
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.35,
    shadowRadius: 6,
    elevation: 6,
  },
  captureButtonDisabled: {
    backgroundColor: "rgba(255,255,255,0.45)",
  },
  captureButtonText: {
    color: "#000000",
    fontSize: 20,
    fontWeight: "700",
    letterSpacing: 0.2,
  },

  // ── Continuous reading button ──────────────────────────────────────────────
  continuousButton: {
    width: "100%",
    backgroundColor: "transparent",
    borderWidth: 2,
    borderColor: "rgba(255,255,255,0.7)",
    borderRadius: 16,
    paddingVertical: 18,
    alignItems: "center",
    justifyContent: "center",
  },
  /** Amber background when continuous mode is active — easy to see at a glance */
  continuousButtonActive: {
    backgroundColor: "#d97706",
    borderColor: "#d97706",
  },
  continuousButtonText: {
    color: "#ffffff",
    fontSize: 18,
    fontWeight: "600",
    letterSpacing: 0.2,
  },
  continuousButtonTextActive: {
    color: "#ffffff",
  },

  // ── Repeat button (secondary) ──────────────────────────────────────────────
  repeatButton: {
    width: "100%",
    backgroundColor: "transparent",
    borderWidth: 2,
    borderColor: "rgba(255,255,255,0.7)",
    borderRadius: 16,
    paddingVertical: 16,
    alignItems: "center",
    justifyContent: "center",
  },
  repeatButtonText: {
    color: "#ffffff",
    fontSize: 18,
    fontWeight: "600",
    letterSpacing: 0.2,
  },
});
