#!/usr/bin/env node
// Scaffolds a Mirabase plugin from ./template. No dependencies: it copies files and fills in three names.
import { cp, mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises"
import { basename, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const USAGE = `Usage: create-mirabase-plugin <directory> [--name <plugin-name>] [--plugin-api <version or file:/path>]

Creates <directory> with a plugin that registers an embedding provider and an MCP tool, a test and a README.
  --name        the plugin's name and the prefix of its ids: a-z, 0-9 and '-', starting with a letter;
                defaults to the directory's name
  --plugin-api  the @mirabase/plugin-api dependency: a version range, or file:/absolute/path to a local build`

const NAME = /^[a-z][a-z0-9-]{0,39}$/u

export async function scaffold(argv) {
  const args = [...argv]
  const options = { name: undefined, pluginApi: "^0.1.0" }
  const positional = []
  while (args.length > 0) {
    const argument = args.shift()
    if (argument === "--help" || argument === "-h") return { code: 0, message: USAGE }
    if (argument === "--name") options.name = args.shift()
    else if (argument === "--plugin-api") options.pluginApi = args.shift()
    else if (argument.startsWith("-")) return { code: 2, message: `Unknown option: ${argument}\n\n${USAGE}` }
    else positional.push(argument)
  }
  if (positional.length !== 1 || options.pluginApi === undefined || options.pluginApi === "") return { code: 2, message: USAGE }
  const target = resolve(positional[0])
  const name = options.name ?? basename(target).toLowerCase()
  if (!NAME.test(name)) {
    return { code: 2, message: `"${name}" cannot be a plugin name: use a-z, 0-9 and '-', starting with a letter (pass --name)` }
  }
  await mkdir(target, { recursive: true })
  if ((await readdir(target)).length > 0) return { code: 1, message: `${target} is not empty` }

  await cp(fileURLToPath(new URL("./template/", import.meta.url)), target, { recursive: true })
  // npm leaves .gitignore out of published packages, so the template carries it under another name.
  await rename(join(target, "_gitignore"), join(target, ".gitignore"))
  // MCP tool names use '_' where the plugin name has '-': tool names are dot-separated lowercase words.
  const prefix = name.replaceAll("-", "_")
  const values = { __PLUGIN_NAME__: name, __TOOL_PREFIX__: prefix, __ENV_PREFIX__: prefix.toUpperCase(), __PLUGIN_API__: options.pluginApi }
  for (const file of ["package.json", "plugin.mjs", "plugin.test.mjs", "README.md"]) {
    const path = join(target, file)
    let text = await readFile(path, "utf8")
    for (const [placeholder, value] of Object.entries(values)) text = text.replaceAll(placeholder, value)
    await writeFile(path, text)
  }
  return {
    code: 0,
    message: `Created ${target}\n\nNext:\n  cd ${positional[0]}\n  npm install\n  npm run check\n  npm test\n\nThen load it: MIRABASE_PROVIDER_PLUGINS=${join(target, "plugin.mjs")}`,
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { code, message } = await scaffold(process.argv.slice(2))
  console.log(message)
  process.exitCode = code
}
