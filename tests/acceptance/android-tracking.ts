import process from 'node:process'

process.env.TIPAMI_ANDROID_TEST_JOURNEY = 'tracking'
await import('./android-buyer')
