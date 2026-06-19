/**
 * ReadAloud — app/index.tsx
 *
 * A single-screen accessibility app for blind users.
 * Opens directly into a full-screen camera view. One button captures a photo,
 * sends it to OCR.space, and reads the extracted text aloud via expo-speech.
 * A second "Repeat" button re-reads the last result.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * SETUP: Replace the API_KEY constant below with your OCR.space API key.
 * Get a free key at https://ocr.space/ocrapi
 * ─────────────────────────────────────────────────────────────────────────────
 */

// ── Your OCR.space API key ───────────────────────────────────────────────────
// Sign up free at https://ocr.space/ocrapi and paste your key here.
const API_KEY = "helloworld"; // ← replace with your own key

// ── Imports ──────────────────────────────────────────────────────────────────
import React, { useCallback, useRef, useState } from "react";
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
import * as Speech from "expo-speech";
import { useSafeAreaInsets } from "react-native-safe-area-context";

// ── Component ─────────────────────────────────────────────────────────────────
export default function ReadAloud() {
  // Camera permissions managed by expo-camera's hook
  const [permission, requestPermission] = useCameraPermissions();

  // Ref to the CameraView so we can call takePictureAsync()
  const cameraRef = useRef<CameraView>(null);

  // Whether an OCR request is in-flight
  const [isLoading, setIsLoading] = useState(false);

  // The last text returned by OCR — used by the Repeat button
  const [lastText, setLastText] = useState<string | null>(null);

  // Safe area insets so the UI respects the notch / home indicator
  const insets = useSafeAreaInsets();

  // ── Helpers ─────────────────────────────────────────────────────────────────

  /**
   * Speak text aloud using the device TTS engine.
   * Stops any current speech first so it doesn't overlap.
   */
  const speak = useCallback((text: string) => {
    Speech.stop();
    Speech.speak(text, { language: "en-US" });
  }, []);

  /**
   * Post an announcement to VoiceOver / TalkBack.
   * VoiceOver users hear this immediately without waiting for the TTS queue.
   */
  const announceForVoiceOver = useCallback((message: string) => {
    AccessibilityInfo.announceForAccessibility(message);
  }, []);

  // ── Main action ──────────────────────────────────────────────────────────────

  /**
   * Tap "Capture and read text":
   *  1. Announce "Reading image…" so VoiceOver speaks it right away.
   *  2. Take a photo and convert it to base64.
   *  3. POST to OCR.space.
   *  4. Speak whatever text comes back, or the fallback phrase.
   */
  const captureAndRead = useCallback(async () => {
    if (!cameraRef.current || isLoading) return;

    setIsLoading(true);

    // Immediate VoiceOver announcement — speaks before the async work begins
    announceForVoiceOver("Reading image…");

    try {
      // Step 1: Capture photo as base64 JPEG
      const photo = await cameraRef.current.takePictureAsync({
        base64: true,
        quality: 0.7, // smaller file → faster upload; still readable by OCR
        skipProcessing: true,
      });

      if (!photo?.base64) {
        throw new Error("Camera returned no image data");
      }

      // Step 2: Send to OCR.space using multipart form data
      const formData = new FormData();
      formData.append("apikey", API_KEY);
      formData.append(
        "base64Image",
        `data:image/jpeg;base64,${photo.base64}`
      );
      formData.append("language", "eng");
      formData.append("isOverlayRequired", "false");

      const response = await fetch("https://api.ocr.space/parse/image", {
        method: "POST",
        body: formData,
      });

      if (!response.ok) {
        throw new Error(`OCR service error: ${response.status}`);
      }

      const data = await response.json();

      // Step 3: Extract the parsed text from the response
      const extractedText: string =
        data?.ParsedResults?.[0]?.ParsedText?.trim() ?? "";

      if (!extractedText) {
        // No text found — speak the fallback and store it for Repeat
        const fallback = "No text found, please try again";
        setLastText(fallback);
        speak(fallback);
        return;
      }

      // Step 4: Speak the result automatically — no second tap required
      setLastText(extractedText);
      speak(extractedText);
    } catch (_error) {
      // Network errors, camera errors, or malformed responses all land here
      const fallback = "No text found, please try again";
      setLastText(fallback);
      speak(fallback);
    } finally {
      setIsLoading(false);
    }
  }, [isLoading, speak, announceForVoiceOver]);

  // ── Repeat action ────────────────────────────────────────────────────────────

  /**
   * Re-reads the last OCR result aloud.
   * If nothing has been captured yet, says so.
   */
  const repeatLast = useCallback(() => {
    if (lastText) {
      speak(lastText);
    } else {
      speak("Nothing to repeat yet. Capture an image first.");
    }
  }, [lastText, speak]);

  // ── Permission states ────────────────────────────────────────────────────────

  // Still waiting for the permission check to resolve
  if (!permission) {
    return <View style={styles.fill} />;
  }

  // User has not granted camera permission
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

  // ── Main screen ───────────────────────────────────────────────────────────────
  return (
    <View style={styles.fill}>
      <StatusBar barStyle="light-content" translucent backgroundColor="transparent" />

      {/*
       * Full-screen camera view.
       * Fills the entire screen behind the control overlay.
       * accessibilityLabel tells VoiceOver what this region is.
       */}
      <CameraView
        ref={cameraRef}
        style={StyleSheet.absoluteFill}
        facing="back"
        accessibilityLabel="Camera viewfinder"
        accessibilityHint="Point at printed text, then activate the Capture button below"
        accessibilityElementsHidden={true} // controls below are the real focus targets
      />

      {/*
       * Semi-transparent overlay at the bottom of the screen.
       * Contains the two accessible buttons.
       */}
      <View
        style={[
          styles.controlsOverlay,
          {
            paddingBottom:
              Platform.OS === "ios" ? insets.bottom + 24 : insets.bottom + 32,
          },
        ]}
        accessibilityViewIsModal={false}
      >
        {/* Loading badge — visible and announced while OCR is running */}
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

        {/*
         * PRIMARY BUTTON — "Capture and read text"
         * Large target, high contrast, well-labelled for VoiceOver.
         */}
        <TouchableOpacity
          style={[
            styles.captureButton,
            isLoading && styles.captureButtonDisabled,
          ]}
          onPress={captureAndRead}
          disabled={isLoading}
          activeOpacity={0.75}
          accessibilityLabel="Capture and read text"
          accessibilityHint="Takes a photo and reads any text found in the image aloud"
          accessibilityRole="button"
          accessibilityState={{ disabled: isLoading, busy: isLoading }}
          testID="capture-button"
        >
          <Text style={styles.captureButtonText}>
            {isLoading ? "Reading…" : "Capture and read text"}
          </Text>
        </TouchableOpacity>

        {/*
         * SECONDARY BUTTON — "Repeat"
         * Smaller, placed below the primary button.
         * Re-reads the last OCR result without taking a new photo.
         */}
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

// ── Styles ────────────────────────────────────────────────────────────────────
const styles = StyleSheet.create({
  /** Fills the entire screen — used as the root container */
  fill: {
    flex: 1,
    backgroundColor: "#000",
  },

  /** Centers children — used on the permission prompt screen */
  center: {
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 32,
    gap: 24,
  },

  // ── Permission prompt ───────────────────────────────────────────────────────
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

  // ── Controls overlay ────────────────────────────────────────────────────────
  /** Semi-transparent panel anchored to the bottom of the screen */
  controlsOverlay: {
    position: "absolute",
    bottom: 0,
    left: 0,
    right: 0,
    paddingTop: 32,
    paddingHorizontal: 20,
    backgroundColor: "rgba(0,0,0,0.55)",
    alignItems: "center",
    gap: 16,
  },

  // ── Loading badge ───────────────────────────────────────────────────────────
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

  // ── Capture button (primary) ────────────────────────────────────────────────
  /**
   * Large, high-contrast button that fills almost the full width.
   * Minimum touch target ≥ 44pt per Apple HIG; this is ~72pt tall.
   */
  captureButton: {
    width: "100%",
    backgroundColor: "#ffffff",
    borderRadius: 16,
    paddingVertical: 22,
    alignItems: "center",
    justifyContent: "center",
    // Subtle shadow so the button reads clearly over the camera feed
    shadowColor: "#000",
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.35,
    shadowRadius: 6,
    elevation: 6,
  },
  captureButtonDisabled: {
    backgroundColor: "rgba(255,255,255,0.55)",
  },
  captureButtonText: {
    color: "#000000",
    fontSize: 20,
    fontWeight: "700",
    letterSpacing: 0.2,
  },

  // ── Repeat button (secondary) ───────────────────────────────────────────────
  /** Smaller, outlined secondary button below the primary one */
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
