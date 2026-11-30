import { Stack } from 'expo-router';
import { stackScreenOptions } from '../../src/ui/chrome';

export default function ScanLayout() {
  return (
    <Stack screenOptions={stackScreenOptions}>
      <Stack.Screen name="index" options={{ title: 'Scan bottles' }} />
      <Stack.Screen name="result" options={{ title: 'Submitted', headerBackVisible: false }} />
    </Stack>
  );
}
