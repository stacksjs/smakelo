export function readAndroidAnrEvents(log: string) {
  // Android's am_anr event contains user, pid, process, flags, and reason.
  return Array.from(log.matchAll(/^[ \t]*(\d+\.\d+)[ \t]+[^\r\n]*\bam_anr\s*:\s*\[\s*\d+,\s*(\d+),\s*([\w.$:-]+)\s*,/gm), ([, time, pid, processName]) => ({
    timestamp: Number(time),
    pid: Number(pid),
    processName,
  }))
}

export function readAndroidAnrStacks(traces: string, event: ReturnType<typeof readAndroidAnrEvents>[number]) {
  const process = traces.split(/(?=^----- pid \d+ at )/m).find((section) => {
    const pid = section.match(/^----- pid (\d+) at /)?.[1]
    const name = section.match(/^Cmd line: ([\w.$:-]+)\s*$/m)?.[1]
    return Number(pid) === event.pid && name === event.processName
  })
  const threads = process?.split(/(?=^"[^"\r\n]+" )/m) ?? []
  function frames(name: string) {
    const thread = threads.find(section => section.startsWith(`"${name}" `))
    return thread?.split(/\r?\n/).map(line => line.trim()).filter(line =>
      /^at [\w.$<>]+\([\w.$: -]+\)$/.test(line)
      || /^native: #\d+ pc [0-9a-f]+ +[\w./@+-]+(?: \([\w.:@$~<>,*&+ -]+\+\d+\))?(?: \(BuildId: [0-9a-f]+\))?$/.test(line),
    ) ?? []
  }
  return { mainStack: frames('main'), renderStack: frames('RenderThread') }
}
