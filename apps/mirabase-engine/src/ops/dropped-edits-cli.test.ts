import { expect, test, vi } from "vitest"

const opened = vi.hoisted(() => vi.fn(() => { throw new Error("the database was opened") }))
vi.mock("./operator-context.js", () => ({ openOperatorDb: opened, openOperatorDbForChanges: opened }))

async function run(...args: readonly string[]): Promise<string> {
  const stderr = vi.spyOn(console, "error").mockImplementation(() => {})
  const argv = process.argv
  try {
    vi.resetModules()
    process.argv = ["node", "dropped-edits-cli.js", ...args]
    await import("./dropped-edits-cli.js")
    await vi.waitFor(() => { expect(stderr).toHaveBeenCalled() })
    return stderr.mock.calls.flat().map(String).join(" ")
  } finally {
    process.argv = argv
    process.exitCode = undefined
    stderr.mockRestore()
  }
}

test("--tenant without a value is refused before the database is opened, also when another flag follows it", async () => {
  for (const args of [["--tenant"], ["--tenant", ""], ["--tenant", "--apply"], ["--apply", "--tenant"], ["--tenant", "--tenant", "acme"]]) {
    expect(await run(...args), args.join(" ")).toContain("accepts only --tenant <id> and --apply")
  }
  expect(opened).not.toHaveBeenCalled()
  // A tenant and the flag in either order get as far as the database.
  for (const args of [["--tenant", "tenant-acme", "--apply"], ["--apply", "--tenant", "tenant-acme"]]) {
    expect(await run(...args), args.join(" ")).toContain("the database was opened")
  }
})
