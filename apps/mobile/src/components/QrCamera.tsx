import { StyleSheet } from 'react-native';
import { CameraView } from 'expo-camera';

/**
 * The live camera that reads QR codes, for `Scanner`. Native: the platform scanner,
 * through expo-camera. The web build has its own, `QrCamera.web.tsx` — see there for
 * why expo-camera's web scanner is not used.
 */
export function QrCamera({
  onCode,
}: {
  onCode: (data: string) => void;
  onError?: (message: string) => void;
}) {
  return (
    <CameraView
      style={StyleSheet.absoluteFill}
      facing="back"
      barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
      onBarcodeScanned={({ data }) => onCode(data)}
    />
  );
}
