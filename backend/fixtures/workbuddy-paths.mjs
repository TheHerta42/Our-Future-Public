import { join, resolve } from 'node:path';

const bridge = resolve(import.meta.dirname, '../../workbuddy-bridge');
const release = 'bin/Release/net8.0-windows';
export const executable = join(bridge, release, 'workbuddy-bridge.exe');
export const fixture = join(bridge, 'tests', release, 'WorkBuddyAutomationChecks.exe');
