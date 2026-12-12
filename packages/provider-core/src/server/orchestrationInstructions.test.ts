import { assert, describe, it } from "@effect/vitest";

import {
  DELEGATE_MODE_INSTRUCTIONS,
  DELEGATE_MODE_OFF_INSTRUCTIONS,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH,
  T3_CODE_ORCHESTRATION_INSTRUCTIONS,
  delegateModePrompt,
  t3AcpPromptWithInstructions,
  t3OrchestrationPrompt,
  t3OrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";

describe("T3 device instructions", () => {
  it("route device work through device_open and give Claude the line that loads the tools", () => {
    for (const intent of ["`device_list`", "`device_open`", "`agent-device`", "ssh", "`hostId`"]) {
      assert.include(T3_CODE_DEVICE_TOOL_INSTRUCTIONS, intent);
    }
    assert.notInclude(T3_CODE_DEVICE_TOOL_INSTRUCTIONS, "ToolSearch");
    const loadLine =
      " Load them with ToolSearch `select:mcp__t3-code__device_list,mcp__t3-code__device_open,mcp__t3-code__device_screenshot,mcp__t3-code__device_close`.";
    assert.include(T3_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH, loadLine);
    assert.equal(
      T3_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH.replace(loadLine, ""),
      T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
    );
  });

  it("open the app before the returned command's snapshots, screenshots and input", () => {
    assert.include(
      T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
      "its snapshots, screenshots and input need `open <app>` first,",
    );
  });

  it("keep the failure rule from taking over or closing a session another thread holds", () => {
    // agent-device's DEVICE_IN_USE advice is to rerun with the owner's --session or close it first.
    assert.include(
      T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
      "follow its advice once, but never reuse or close another session unless the user explicitly asked; if it still fails,",
    );
  });

  it("reach OpenCode and Cursor only when the session holds device access", () => {
    assert.include(t3OrchestrationSystemPrompt(true, true), T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(t3OrchestrationSystemPrompt(true, false), "## Chill Code devices");
    assert.isUndefined(t3OrchestrationSystemPrompt(false, true));

    const firstRun = (hasDeviceTools: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools,
        orchestrationDelivered: false,
        deviceInstructionsDelivered: false,
      });
    assert.include(firstRun(true), T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(firstRun(false), "## Chill Code devices");

    const laterRun = (deviceInstructionsDelivered: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools: true,
        orchestrationDelivered: true,
        deviceInstructionsDelivered,
      });
    assert.include(laterRun(false), T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(laterRun(false), T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(laterRun(true), "Check the login screen.");

    // A provider's own guidance reaches a conversation that already had the rest.
    const providerRun = (providerInstructionsDelivered: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools: false,
        orchestrationDelivered: true,
        deviceInstructionsDelivered: false,
        providerInstructions: "Mark awaited shells.",
        providerInstructionsDelivered,
      });
    assert.include(providerRun(false), "Mark awaited shells.");
    assert.notInclude(providerRun(false), T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(providerRun(true), "Check the login screen.");
  });

  it("reach ACP agents again when device access changes mid-thread", () => {
    const state = { interactionMode: "default", hasT3Mcp: true, hasDeviceTools: false } as const;
    const withDevices = t3AcpPromptWithInstructions({
      prompt: "Check the login screen.",
      state: { ...state, hasDeviceTools: true },
      previousState: state,
    });
    assert.include(withDevices, T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.equal(
      t3AcpPromptWithInstructions({ prompt: "Again.", state, previousState: state }),
      "Again.",
    );
    assert.notInclude(
      t3AcpPromptWithInstructions({ prompt: "Hi.", state }),
      "## Chill Code devices",
    );
  });
});

describe("Delegate mode instructions", () => {
  it("name both subagent paths, stay terse and apply only to the top-level agent", () => {
    assert.isBelow(new TextEncoder().encode(DELEGATE_MODE_INSTRUCTIONS).length, 700);
    assert.include(DELEGATE_MODE_INSTRUCTIONS, "native subagent tool");
    assert.include(DELEGATE_MODE_INSTRUCTIONS, "`delegate_task` when available");
    assert.include(DELEGATE_MODE_INSTRUCTIONS, "only to this thread's top-level agent");
  });

  it("deliver prompt-prefix text once, again after re-enable, and say when it is off", () => {
    const send = (enabled: boolean, delivered: boolean) =>
      delegateModePrompt({ prompt: "fix it", enabled, delivered });
    const first = send(true, false);
    assert.include(first.prompt, DELEGATE_MODE_INSTRUCTIONS);
    assert.isTrue(first.delivered);
    assert.deepEqual(send(true, true), { prompt: "fix it", delivered: true });
    const off = send(false, true);
    assert.include(off.prompt, DELEGATE_MODE_OFF_INSTRUCTIONS);
    assert.isFalse(off.delivered);
    assert.deepEqual(send(false, false), { prompt: "fix it", delivered: false });
    assert.include(send(true, false).prompt, DELEGATE_MODE_INSTRUCTIONS);
  });

  it("keep a native slash command first and leave delivery for the next prompt", () => {
    assert.deepEqual(delegateModePrompt({ prompt: "/compact", enabled: true, delivered: false }), {
      prompt: "/compact",
      delivered: false,
    });
  });

  it("reach ACP agents with and without Chill Code tools, and again when toggled", () => {
    const state = { interactionMode: "default" as const, hasT3Mcp: false, hasDeviceTools: false };
    const on = { ...state, delegateMode: true };
    const first = t3AcpPromptWithInstructions({ prompt: "go", state: on });
    assert.include(first, DELEGATE_MODE_INSTRUCTIONS);
    assert.notInclude(first, "Chill Code orchestration");
    assert.equal(t3AcpPromptWithInstructions({ prompt: "go", state: on, previousState: on }), "go");
    const off = t3AcpPromptWithInstructions({ prompt: "go", state, previousState: on });
    assert.include(off, DELEGATE_MODE_OFF_INSTRUCTIONS);
    assert.notInclude(off, DELEGATE_MODE_INSTRUCTIONS);
    assert.include(
      t3AcpPromptWithInstructions({ prompt: "go", state: on, previousState: state }),
      DELEGATE_MODE_INSTRUCTIONS,
    );
  });

  it("reach a bare ACP thread with only the delegate text", () => {
    const state = { interactionMode: "default" as const, hasT3Mcp: false, hasDeviceTools: false };
    assert.equal(t3AcpPromptWithInstructions({ prompt: "go", state, bare: true }), "go");
    const on = { ...state, delegateMode: true };
    const sent = t3AcpPromptWithInstructions({ prompt: "go", state: on, bare: true });
    assert.include(sent, DELEGATE_MODE_INSTRUCTIONS);
    assert.notInclude(sent, "Default");
    assert.equal(
      t3AcpPromptWithInstructions({ prompt: "go", state: on, previousState: on, bare: true }),
      "go",
    );
    assert.include(
      t3AcpPromptWithInstructions({ prompt: "go", state, previousState: on, bare: true }),
      DELEGATE_MODE_OFF_INSTRUCTIONS,
    );
  });
});
