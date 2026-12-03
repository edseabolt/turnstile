/**
 * @fileoverview Probe logger: records the envelope/verdict stream a real
 * adapter run produces and persists it as a JSON fixture. A conformance run
 * reads a fixture back and replays the recorded envelopes through the gate
 * core, asserting the verdict stream still matches the recording. The logger
 * is independent of any adapter: it only moves plain JSON-safe steps in and
 * out of fixture files.
 */

import * as fs from "node:fs"
import * as path from "node:path"
import type { GateVerdict, HarnessEvent } from "../../src/adapter/core.ts"

/** One recorded adapter step: the envelope fed to the core and its verdict. */
export interface ProbeStep {
  /** The step's name, unique within a recording. */
  name: string
  /** The adapter whose run produced the envelope (`claude-code` | `opencode`). */
  adapter: string
  /** The host payload the adapter translated into the envelope. */
  payload?: unknown
  /**
   * The named pre-step context setup applied before enforcement (a key of
   * the conformance runner's setup table); omitted means a fresh context.
   */
  setup?: string
  /** The envelope the adapter translated from its host payload. */
  event: HarnessEvent
  /** The verdict the core returned for the envelope. */
  verdict: GateVerdict
}

/** A complete recording: the ordered steps of one adapter run. */
export interface ProbeRecording {
  /** The recorded steps, in enforcement order. */
  steps: ProbeStep[]
}

/**
 * Records probe steps and serializes them to fixture files. `record` accepts
 * plain JSON-safe steps only: fixture round-trips go through `JSON.stringify`,
 * so a step carrying functions or cycles is a caller bug, not a logger concern.
 */
export class ProbeLogger {
  private readonly steps: ProbeStep[] = []

  /**
   * Records one step, appending it to the run's stream.
   * @param step The step to record (adopted as-is).
   * @returns Nothing.
   */
  record(step: ProbeStep): void {
    this.steps.push(step)
  }

  /**
   * The recording so far, deep-copied so later mutation of recorded steps
   * cannot change an already-taken snapshot.
   * @returns The recording snapshot.
   */
  recording(): ProbeRecording {
    return { steps: structuredClone(this.steps) }
  }

  /**
   * The recording as fixture JSON (2-space indent, trailing newline).
   * @returns The serialized recording.
   */
  toJSON(): string {
    return `${JSON.stringify(this.recording(), null, 2)}\n`
  }

  /**
   * Writes the recording to a fixture file, creating the parent directory
   * when missing.
   * @param filePath The fixture file to write.
   * @returns Resolves when the file is written.
   */
  async writeFixture(filePath: string): Promise<void> {
    await fs.promises.mkdir(path.dirname(filePath), { recursive: true })
    await fs.promises.writeFile(filePath, this.toJSON(), "utf8")
  }

  /**
   * Parses fixture JSON into a logger whose steps replay in record order.
   * @param json The fixture contents.
   * @returns The logger holding the parsed steps.
   */
  static parse(json: string): ProbeLogger {
    const parsed = JSON.parse(json) as ProbeRecording
    const logger = new ProbeLogger()
    for (const step of parsed.steps) logger.record(step)
    return logger
  }

  /**
   * Reads a fixture file and parses it.
   * @param filePath The fixture file to read.
   * @returns Resolves to the logger holding the fixture's steps.
   */
  static async readFixture(filePath: string): Promise<ProbeLogger> {
    return ProbeLogger.parse(await fs.promises.readFile(filePath, "utf8"))
  }
}
