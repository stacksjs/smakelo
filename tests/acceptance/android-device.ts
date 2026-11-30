import { strict as assert } from 'node:assert'
import { resolve } from 'node:path'
import process from 'node:process'
import { waitFor } from '@stacksjs/testing/browser'
import { createAndroidEmulator } from 'craft-native/android'

export const packageName = 'org.tipami.app'
type AndroidNode = Record<string, string>

function normalized(text: string) {
  return text.replace(/\s+/g, ' ').trim()
}

function matching(label: string) {
  const expected = normalized(label)
  return (node: AndroidNode) => normalized(node.text ?? '') === expected
    || normalized(node['content-desc'] ?? '') === expected
    || node['resource-id'] === label
}

function bounds(node: AndroidNode): [number, number, number, number] {
  const points = node.bounds?.match(/-?\d+/g)?.map(Number)
  assert(points?.length === 4, 'Expected a native control with screen bounds')
  return [points[0]!, points[1]!, points[2]!, points[3]!]
}

export async function startAndroidDevice(sdk: string, artifactsDirectory: string) {
  const image = process.arch === 'arm64'
    ? 'system-images;android-35;default;arm64-v8a'
    : 'system-images;android-35;google_apis;x86_64'
  const emulator = await createAndroidEmulator({
    sdkRoot: sdk,
    sdkmanager: resolve(sdk, 'cmdline-tools/latest/bin/sdkmanager'),
    avdmanager: resolve(sdk, 'cmdline-tools/latest/bin/avdmanager'),
    image,
    acceleration: 'hardware',
    virtualCpus: 3,
    memoryMb: 3072,
    artifactsDirectory,
  })

  async function adb(...args: string[]): Promise<string> {
    const child = Bun.spawn([emulator.adb, '-s', emulator.serial, ...args], {
      env: emulator.env,
      stdout: 'pipe',
      stderr: 'pipe',
      signal: AbortSignal.timeout(60_000),
    })
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    const failure = args.includes('text') ? 'shell input text failed' : `${args.join(' ')}: ${stderr || stdout}`
    assert.equal(code, 0, `adb ${failure}`)
    return stdout.trim()
  }

  async function uiNodes(): Promise<AndroidNode[]> {
    const deviceUi = '/data/local/tmp/tipami-acceptance.xml'
    try {
      await adb('shell', 'uiautomator', 'dump', deviceUi)
      const xml = await adb('exec-out', 'cat', deviceUi)
      return Array.from(xml.matchAll(/<node\s+([^>]+)>/g), ([, attributes]) =>
        Object.fromEntries(Array.from(attributes!.matchAll(/([\w:-]+)="([^"]*)"/g), match => [match[1]!, match[2]!])),
      )
    }
    catch {
      return []
    }
  }

  async function tapNode(node: AndroidNode) {
    const [left, top, right, bottom] = bounds(node)
    await adb('shell', 'input', 'tap', String(Math.round((left + right) / 2)), String(Math.round((top + bottom) / 2)))
  }

  async function findNode(label: string, scroll?: 'up' | 'down', enabled = false) {
    let remaining = scroll ? 8 : 0
    const matches = matching(label)
    return waitFor(async () => {
      const nodes = await uiNodes()
      const target = nodes.find(node => matches(node) && (!enabled || node.enabled === 'true'))
      if (target)
        return target
      const area = nodes.find(node => node.scrollable === 'true')
      if (area && remaining > 0) {
        remaining--
        const [left, top, right, bottom] = bounds(area)
        const x = String(Math.round((left + right) / 2))
        const start = String(Math.round(top + (bottom - top) * 0.75))
        const end = String(Math.round(top + (bottom - top) * 0.3))
        await adb('shell', 'input', 'swipe', x, scroll === 'down' ? start : end, x, scroll === 'down' ? end : start, '350')
      }
      return undefined
    }, 35_000, { label })
  }

  async function press(label: string, scroll?: 'up' | 'down') {
    await tapNode(await findNode(label, scroll, true))
  }

  async function enterText(id: string, value: string, checkValue = true) {
    const matchesField = (node: AndroidNode) => node.class === 'android.widget.EditText' && node.package === packageName
      && node['resource-id'] === id && node.enabled === 'true'
    const field = await waitFor(async () => (await uiNodes()).find(matchesField), 25_000, { label: id })
    await tapNode(field)
    await waitFor(async () => (await uiNodes()).find(node => matchesField(node) && node.focused === 'true'),
      15_000, { label: `${id} has keyboard focus` })

    // Issue a fresh key event for each character, as the Android keyboard does.
    for (const character of value) {
      const key = character === ' ' ? '%s' : character
      await adb('shell', 'input', 'text', `'${key.replaceAll("'", "'\\''")}'`)
    }
    if (checkValue) {
      await waitFor(async () => (await uiNodes()).find(node => matchesField(node) && node.text === value),
        15_000, { label: `${id} contains the fixture text` })
    }
    const keyboard = await adb('shell', 'dumpsys', 'input_method')
    if (/m(?:IsInputViewShown|InputShown)=true/.test(keyboard))
      await adb('shell', 'input', 'keyevent', 'KEYCODE_BACK')
  }

  async function open(path: string) {
    await adb('shell', 'am', 'start', '-W', '-a', 'android.intent.action.VIEW', '-d', `tipami://${path}`, '-p', packageName)
  }

  return { adb, uiNodes, tapNode, visible: findNode, press, enterText, open, dispose: emulator.dispose }
}
