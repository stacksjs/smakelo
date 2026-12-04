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

function matching(label: string | RegExp) {
  if (label instanceof RegExp)
    return (node: AndroidNode) => [node.text, node['content-desc']].some(text => text && label.test(normalized(text)))
  const expected = normalized(label)
  return (node: AndroidNode) => normalized(node.text ?? '') === expected
    || normalized(node['content-desc'] ?? '') === expected
    || node['resource-id'] === label
}

function visibleBounds(node: AndroidNode): [number, number, number, number] | undefined {
  const points = node.bounds?.match(/-?\d+/g)?.map(Number)
  if (points?.length !== 4)
    return

  const [left, top, right, bottom] = points as [number, number, number, number]
  if (left < right && top < bottom)
    return [left, top, right, bottom]
}

export async function startAndroidDevice(sdk: string, artifactsDirectory: string, image = process.arch === 'arm64'
  ? 'system-images;android-35;default;arm64-v8a'
  : 'system-images;android-35;google_apis;x86_64') {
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
    const bounds = visibleBounds(node)
    assert(bounds, 'Expected a native control with visible screen bounds')
    const [left, top, right, bottom] = bounds
    const x = Math.round((left + right) / 2)
    const y = Math.round((top + bottom) / 2)
    await adb('shell', 'input', 'tap', String(x), String(y))
    return { x, y }
  }

  async function findNode(
    label: string | RegExp,
    scroll?: 'up' | 'down',
    enabled = false,
    swipeFraction = 0.5,
    ready?: (node: AndroidNode) => boolean | Promise<boolean>,
    scrollWithin?: string,
  ) {
    let remaining = scroll ? 8 : 0
    const matches = matching(label)
    return waitFor(async () => {
      const nodes = await uiNodes()
      const candidates = nodes.filter(node => matches(node) && (!enabled || node.enabled === 'true') && visibleBounds(node))
      for (const candidate of candidates) {
        if (!ready || await ready(candidate))
          return candidate
      }
      // Craft identifies the scroll viewport on the refresh wrapper. Android
      // reports scrollability on the native scrolling child inside it.
      const scrollBounds = nodes.filter(node => scrollWithin
        ? node['resource-id'] === scrollWithin
        : node.scrollable === 'true').map(visibleBounds).find(Boolean)
      if (scrollBounds && remaining > 0) {
        remaining--
        const [left, top, right, bottom] = scrollBounds
        const x = String(Math.round(left + (right - left) * swipeFraction))
        const start = String(Math.round(top + (bottom - top) * 0.75))
        const end = String(Math.round(top + (bottom - top) * 0.3))
        await adb('shell', 'input', 'swipe', x, scroll === 'down' ? start : end, x, scroll === 'down' ? end : start, '350')
      }
      return undefined
    }, 35_000, { label: String(label) })
  }

  async function press(label: string, scroll?: 'up' | 'down', scrollWithin?: string) {
    await tapNode(await findNode(label, scroll, true, undefined, undefined, scrollWithin))
  }

  async function pressInHorizontalRow(label: string, rowId: string, toward: 'start' | 'end') {
    const matches = matching(label)
    let swipes = 4
    const target = await waitFor(async () => {
      const nodes = await uiNodes()
      const row = nodes.find(node => node['resource-id'] === rowId)
      const bounds = row && visibleBounds(row)
      if (!bounds)
        return undefined
      const [left, top, right, bottom] = bounds
      const button = nodes.find((node) => {
        const frame = visibleBounds(node)
        return frame && frame[0] >= left && frame[2] <= right && frame[1] >= top && frame[3] <= bottom
          && node.enabled === 'true' && matches(node)
      })
      if (button)
        return button
      if (swipes > 0) {
        swipes--
        const leading = Math.round(left + (right - left) * 0.2)
        const trailing = Math.round(right - (right - left) * 0.2)
        const [from, to] = toward === 'end' ? [trailing, leading] : [leading, trailing]
        const y = String(Math.round((top + bottom) / 2))
        await adb('shell', 'input', 'swipe', String(from), y, String(to), y, '350')
      }
    }, 35_000, { label: `${label} in ${rowId}` })
    await tapNode(target)
  }

  function imeIsVisible(displays: string) {
    return /\btype=ime\b[^\r\n]*\bvisible=true\b/.test(displays)
  }

  async function dismissKeyboard() {
    const keyboardIsVisible = async () => imeIsVisible(await adb('shell', 'dumpsys', 'window', 'displays'))
    if (!await keyboardIsVisible())
      return false

    await adb('shell', 'input', 'keyevent', 'KEYCODE_BACK')
    await waitFor(async () => !await keyboardIsVisible(), 12_000, { label: 'Android dismissed the keyboard' })
    return true
  }

  function describeFocus(node?: AndroidNode) {
    return node ? {
      packageName: node.package,
      id: node['resource-id'],
      className: node.class,
      bounds: node.bounds,
      enabled: node.enabled === 'true',
      focused: node.focused === 'true',
    } : null
  }

  async function enterText(id: string, value: string, checkValue = true) {
    const isField = (node: AndroidNode) => node.class === 'android.widget.EditText' && node.package === packageName
      && node['resource-id'] === id
    const matchesField = (node: AndroidNode) => isField(node) && node.enabled === 'true'
    const field = await waitFor(async () => (await uiNodes()).find(matchesField), 25_000, { label: id })
    const tappedAt = performance.now()
    const tap = await tapNode(field)
    const observations: {
      elapsedMs: number
      field: ReturnType<typeof describeFocus>
      focusedControl: ReturnType<typeof describeFocus>
    }[] = []
    try {
      await waitFor(async () => {
        const nodes = await uiNodes()
        observations.push({
          elapsedMs: Math.round(performance.now() - tappedAt),
          field: describeFocus(nodes.find(isField)),
          focusedControl: describeFocus(nodes.find(node => node.focused === 'true')),
        })
        return nodes.find(node => matchesField(node) && node.focused === 'true')
      }, 15_000, { label: `${id} has keyboard focus` })
    }
    catch (error) {
      const displays = await adb('shell', 'dumpsys', 'window', 'displays').catch(() => null)
      const window = displays?.match(/\bmCurrentFocus=Window\{[^\r\n]*?\bu\d+ ([\w.$/]+)/)?.[1] ?? null
      const diagnostics = { field: describeFocus(field), tap, observations, window, imeVisible: displays === null ? null : imeIsVisible(displays) }
      await Bun.write(resolve(artifactsDirectory, 'android-input-focus.json'), JSON.stringify(diagnostics, null, 2))
        .catch(() => console.warn('Could not save Android input focus evidence.'))
      throw error
    }

    // Issue a fresh key event for each character, as the Android keyboard does.
    for (const character of value) {
      const key = character === ' ' ? '%s' : character
      await adb('shell', 'input', 'text', `'${key.replaceAll("'", "'\\''")}'`)
    }
    if (checkValue) {
      await waitFor(async () => (await uiNodes()).find(node => matchesField(node) && node.text === value),
        15_000, { label: `${id} contains the fixture text` })
    }
    await dismissKeyboard()
  }

  async function open(path: string) {
    await adb('shell', 'am', 'start', '-W', '-a', 'android.intent.action.VIEW', '-d', `tipami://${path}`, '-p', packageName)
  }

  async function screenshot(name: string) {
    const deviceImage = '/data/local/tmp/tipami-acceptance.png'
    await adb('shell', 'screencap', '-p', deviceImage)
    await adb('pull', deviceImage, resolve(artifactsDirectory, `${name}.png`))
  }

  return { adb, uiNodes, tapNode, visible: findNode, press, pressInHorizontalRow, enterText, dismissKeyboard, open, screenshot, dispose: emulator.dispose }
}
