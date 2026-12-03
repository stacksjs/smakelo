import { expect, test } from 'bun:test'
import { readAndroidAnrEvents, readAndroidAnrMainStack } from '../acceptance/android-anr'

test('captures only the main stack belonging to the reported Android ANR owner', () => {
  const events = readAndroidAnrEvents([
    '1796302800.120   587  3135 I am_anr  : [0,982,com.android.launcher3,0,Input dispatching timed out]',
    '         1796302802.410   587  3135 I am_anr  : [0,1244,com.google.android.permissioncontroller,0,Fixture data]',
  ].join('\n'))
  expect(events).toEqual([
    { timestamp: 1796302800.120, pid: 982, processName: 'com.android.launcher3' },
    { timestamp: 1796302802.410, pid: 1244, processName: 'com.google.android.permissioncontroller' },
  ])
  const traces = `----- pid 1244 at 2026-12-03 13:20:02 -----
Cmd line: com.google.android.permissioncontroller
"main" prio=5 tid=1 Blocked
  native: #00 pc 00124abc /apex/com.android.art/lib64/libart.so (Wait+8)
  at android.os.BinderProxy.transactNative(Native method)
  at com.android.permissioncontroller.GrantPermissionsActivity.onResume(GrantPermissionsActivity.java:88)
  - fixture data outside the call stack
"Binder:1244_1" prio=5 tid=2 Sleeping
  at android.os.Binder.blockUntilThreadAvailable(Native method)
----- end 1244 -----
----- pid 982 at 2026-12-03 13:20:02 -----
Cmd line: com.android.launcher3
"main" prio=5 tid=1 Blocked
  at com.android.launcher3.Launcher.onResume(Launcher.java:180)
----- end 982 -----`
  expect(readAndroidAnrMainStack(traces, events[1]!)).toEqual([
    'native: #00 pc 00124abc /apex/com.android.art/lib64/libart.so (Wait+8)',
    'at android.os.BinderProxy.transactNative(Native method)',
    'at com.android.permissioncontroller.GrantPermissionsActivity.onResume(GrantPermissionsActivity.java:88)',
  ])
  expect(readAndroidAnrMainStack(traces, { ...events[1]!, processName: 'org.tipami.app' })).toEqual([])
})
