import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { makeKey, openArchive } from "../src/archive.ts"
import { defaultConfig } from "../src/config.ts"
import type { V2HistoryEntry } from "../src/host.ts"
import { installContextKeeper } from "../src/main.ts"
import { assistant, completed, mockHost, request, user, visibleTool } from "./mock-host.ts"

test("long turn → compaction hook → plugin restart → card, exact requirement and exact tool result", async () => {
  const dir = mkdtempSync(join(tmpdir(), "context-keeper-e2e-"))
  const path = join(dir, "archive.sqlite")
  const cleaned: (() => void | Promise<void>)[] = []
  const log = { warn(message: string) { throw new Error(message) } }
  const config = { ...defaultConfig, contextWindowOverride: 100 }

  async function start() {
    const archive = await openArchive(path, log)
    if (!archive) throw new Error("Missing test archive.")
    cleaned.push(() => archive.close())
    const mock = mockHost(dir)
    const stop = await installContextKeeper(mock.host, config, archive, log)
    cleaned.push(stop)
    return { mock, stop }
  }

  try {
    const { mock, stop } = await start()
    const requirement = "Legacy migration: preserve the old config format exactly.  \r\n"
    const original = "Old schema: legacy config v1  \r\n".repeat(180)
    const stepID = "msg_step_1"
    const callID = "call_1"
    const toolID = makeKey("ses_test", stepID, callID)
    const requirementID = makeKey("ses_test", undefined, "msg_requirement")
    const history: V2HistoryEntry[] = [user("msg_requirement", requirement)]
    const transcript = request([
      { role: "user", id: "msg_requirement", content: [{ type: "text", text: requirement }] },
    ])
    mock.setHistory(async () => history)
    await mock.emit("context", structuredClone(transcript))
    await mock.call("card_update", {
      goal: "Finish the migration",
      constraints: ["Preserve the old config format"],
      findings: [{ text: "Original user requirement", refs: [requirementID] }],
      next_step: "Run compatibility tests",
    })

    let firstCut = 0
    for (let round = 1; round <= 24; round++) {
      const step = `msg_step_${round}`
      const call = `call_${round}`
      history.push(assistant(step, completed(call, original)))
      transcript.messages.push(...visibleTool(step, call, "read", original))
      const event = structuredClone(transcript)
      await mock.emit("context", event)
      if (!firstCut && JSON.stringify(event.messages).includes(`[archive_id: ${toolID}]`)) firstCut = round
    }
    expect(firstCut).toBe(5)

    const boundary = structuredClone(transcript)
    await mock.emit("compaction", boundary)
    expect(boundary.messages).toEqual(transcript.messages)
    expect(boundary.system.some((part) => part.text.includes("Preserve the old config format"))).toBe(true)
    await stop()

    // В тесте итог сводки подаётся через мок: штатный суммаризатор запускает сам OpenCode.
    const { mock: restarted } = await start()
    const summary = "Continue the config migration."
    const next = request([
      { role: "user", id: "msg_summary", content: [{ type: "text", text: summary }] },
      { role: "user", id: "msg_continue", content: [{ type: "text", text: "Доделай миграцию" }] },
    ])
    restarted.setHistory(async () => [
      { type: "compaction", id: "msg_summary", status: "completed", reason: "manual", summary, time: { created: 0 } },
      user("msg_continue", "Доделай миграцию"),
    ])
    await restarted.emit("context", next)
    const rendered = next.system.map((part) => part.text).join("\n")
    expect(rendered).toContain("Preserve the old config format")
    expect(rendered).toContain("Run compatibility tests")
    const results = await restarted.call("memory_search", { query: "preserve old format" })
    if (typeof results !== "string") throw new Error("Missing search response.")
    expect(JSON.parse(results).matches).toContainEqual(expect.objectContaining({ id: requirementID, tool: null }))
    expect(await restarted.call("memory_get", { id: requirementID })).toBe(requirement)
    expect(await restarted.call("memory_get", { id: toolID })).toBe(original)
  } finally {
    for (const cleanup of cleaned.reverse()) await cleanup()
    rmSync(dir, { recursive: true, force: true })
  }
})
