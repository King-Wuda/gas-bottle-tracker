import { Stack } from 'expo-router';
import { stackScreenOptions } from '../../src/ui/chrome';

export default function BypassLayout() {
  return (
    <Stack screenOptions={stackScreenOptions}>
      <Stack.Screen name="index" options={{ title: 'Bypass' }} />
      <Stack.Screen name="[batchId]" options={{ title: 'Record a bypass' }} />
    </Stack>
  );
}
