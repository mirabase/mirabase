import { checkPlugin, formatPluginCheckReport, loadPluginModule } from "./check.js"

const USAGE = `Usage: mirabase-plugin check <plugin.mjs> [--conformance] [--unscored-rerank] [--env NAME=VALUE]... [--json]

Checks a Mirabase plugin without an engine: the export, every provider, MCP tool, file parser and hook it registers.
  --conformance      also create each provider and run the conformance kit on it and on each hook (this calls them)
  --unscored-rerank  rerank providers return an order without scores
  --env NAME=VALUE   a variable handed to the factories with --conformance; repeat for more
  --json             print the report as JSON
Exit code: 0 when every check passes, 1 when one fails, 2 for a usage error.`

export async function main(argv: readonly string[], write: (text: string) => void = (text) => console.log(text)): Promise<number> {
  const [command, ...rest] = argv
  if (command === undefined || command === "--help" || command === "-h" || command === "help") {
    write(USAGE)
    return command === undefined ? 2 : 0
  }
  if (command !== "check") {
    write(`Unknown command: ${command}\n\n${USAGE}`)
    return 2
  }
  const env: Record<string, string> = {}
  const files: string[] = []
  let conformance = false
  let rerankScored = true
  let json = false
  for (let index = 0; index < rest.length; index += 1) {
    const argument = rest[index] ?? ""
    if (argument === "--conformance") conformance = true
    else if (argument === "--unscored-rerank") rerankScored = false
    else if (argument === "--json") json = true
    else if (argument === "--env") {
      const pair = rest[index + 1] ?? ""
      const split = pair.indexOf("=")
      if (split < 1) {
        write(`--env needs NAME=VALUE\n\n${USAGE}`)
        return 2
      }
      env[pair.slice(0, split)] = pair.slice(split + 1)
      index += 1
    } else if (argument.startsWith("-")) {
      write(`Unknown option: ${argument}\n\n${USAGE}`)
      return 2
    } else files.push(argument)
  }
  const [file] = files
  if (file === undefined || files.length !== 1) {
    write(`check needs one plugin file\n\n${USAGE}`)
    return 2
  }
  let plugin: unknown
  try {
    plugin = await loadPluginModule(file)
  } catch (error) {
    write(`Cannot load ${file}: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
  const report = await checkPlugin(plugin, { env, conformance, rerankScored })
  write(json ? JSON.stringify(report, null, 2) : formatPluginCheckReport(report))
  return report.ok ? 0 : 1
}
