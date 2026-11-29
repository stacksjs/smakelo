const source = new URL('../node_modules/ts-maps/src/core-map/ts-maps.css', import.meta.url)
const destination = new URL('../resources/assets/styles/ts-maps.css', import.meta.url)
const stylesheet = await Bun.file(source).text()

await Bun.write(destination, `/* Vendored from ts-maps. Regenerate with bun run sync:map-css. */\n${stylesheet}`)
