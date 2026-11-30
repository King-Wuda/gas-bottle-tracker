import { Stack } from 'expo-router';
import { stackScreenOptions } from '../../src/ui/chrome';

export default function NewLayout() {
  return (
    <Stack screenOptions={stackScreenOptions}>
      <Stack.Screen name="index" options={{ title: 'New batch' }} />
      <Stack.Screen name="line-items" options={{ title: 'Gases in this batch' }} />
      <Stack.Screen name="confirm" options={{ title: 'Batch created', headerBackVisible: false }} />
    </Stack>
  );
}
