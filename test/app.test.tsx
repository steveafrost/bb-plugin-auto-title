// @vitest-environment happy-dom
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { ComponentType } from "react";
import * as appModule from "../app";
import { resetSettingsStore } from "../app";
import type { SettingsSnapshot, SettingsUpdate } from "../contracts";

const SECRET = "sk-test-secret-value";
const choices: SettingsSnapshot["choices"] = [
  { id: "automatic", name: "Automatic", status: { ready: true } },
  { id: "custom", name: "Custom endpoint", status: { ready: false } },
  { id: "cloud", name: "BB Cloud", status: { ready: true } },
  { id: "plugin:local-ai", name: "Local AI", status: { ready: false, message: "Sign in to Local AI." } },
  { id: "provider", name: "Thread provider", status: { ready: true, message: "Starts a hidden helper thread for each check." } },
];
const defaults: SettingsSnapshot = { modelSource: "automatic", customUrl: "", customModel: "", customApiKeySet: false, interval: 10, choices };

afterEach(() => { cleanup(); resetSettingsStore(); vi.useRealTimers(); });

/** A stand-in for the server: applies updates as the real handlers do. */
function server(initial: Partial<SettingsSnapshot> = {}) {
  let current: SettingsSnapshot = { ...defaults, ...initial };
  const withReadiness = () => ({
    ...current,
    choices: current.choices.map((choice) => choice.id === "custom" ? { ...choice, status: { ready: !!current.customUrl && !!current.customModel } } : choice),
  });
  const get = vi.fn(async (_input: null) => withReadiness());
  const update = vi.fn(async (input: SettingsUpdate) => {
    const { customApiKey, ...rest } = input;
    current = { ...current, ...rest, ...(customApiKey === undefined ? {} : { customApiKeySet: !!customApiKey }) };
    return withReadiness();
  });
  return { get, update, set(next: Partial<SettingsSnapshot>) { current = { ...current, ...next }; }, rpc: { "settings.get": get, "settings.update": update } };
}

async function sections() {
  const app = await loadPluginApp(appModule);
  return app.settingsSections;
}
/** Both sections on one page, as BB renders them. */
async function mount(backend = server()) {
  const [model, checks] = await sections();
  const Model = model!.component as ComponentType;
  const Checks = checks!.component as ComponentType;
  const Page = () => <><Model /><Checks /></>;
  const view = renderSlot({ component: Page }, {}, { rpc: backend.rpc as never });
  await waitFor(() => expect((view.getByLabelText("Model source") as HTMLSelectElement).disabled).toBe(false));
  return { ...backend, view, source: () => view.getByLabelText("Model source") as HTMLSelectElement, interval: () => view.getByLabelText("Recheck interval") as HTMLInputElement };
}
const field = (view: { getByLabelText(text: string): HTMLElement }, label: string) => view.getByLabelText(label) as HTMLInputElement;
const type = (input: HTMLElement, value: string) => fireEvent.change(input, { target: { value } });

describe("Auto Title settings page", () => {
  it("registers two plain sections without rules in their titles", async () => {
    const registered = await sections();
    expect(registered.map(({ id, title, description }) => ({ id, title, description }))).toEqual([
      { id: "model-source", title: "Title model", description: undefined },
      { id: "title-checks", title: "Title checks", description: undefined },
    ]);
  });

  it("shows the source and the interval by default, with the custom endpoint behind a collapsed Advanced row", async () => {
    const { view, get, source, interval } = await mount();
    // Both sections share one request.
    expect(get).toHaveBeenCalledTimes(1);
    expect(source().value).toBe("automatic");
    expect(interval().value).toBe("10");
    expect(interval().min).toBe("1");
    expect(interval().max).toBe("100");
    expect(view.getByText("messages")).toBeTruthy();
    const advanced = view.getByRole("button", { name: /Advanced/ });
    expect(advanced.getAttribute("aria-expanded")).toBe("false");
    expect(advanced.textContent).toBe("AdvancedCustom endpoint");
    for (const label of ["Endpoint URL", "Model", "API key"]) expect(view.queryByLabelText(label)).toBeNull();
    expect(view.queryByRole("button", { name: "Save endpoint" })).toBeNull();
    // A ready source without a note shows no status line.
    expect(view.queryByRole("status")?.textContent ?? "").toBe("");
    expect(view.queryByRole("alert")).toBeNull();
    // No label carries a rule in parentheses.
    for (const label of view.container.querySelectorAll("label")) expect(label.textContent).not.toMatch(/[()]/);
    expect(view.container.querySelectorAll(".at-card")).toHaveLength(2);
  });

  it("discloses the endpoint fields at once when Custom endpoint is selected, and hides the Advanced row", async () => {
    const { view, update, source } = await mount();
    fireEvent.change(source(), { target: { value: "custom" } });
    await waitFor(() => expect(view.getByLabelText("Endpoint URL")).toBeTruthy());
    expect(update).toHaveBeenCalledExactlyOnceWith({ modelSource: "custom" });
    expect(field(view, "Endpoint URL").placeholder).toBe("https://api.example.com/v1/chat/completions");
    expect(field(view, "Endpoint URL").type).toBe("url");
    expect(field(view, "Model").placeholder).toBe("gpt-4.1-mini");
    expect(field(view, "API key").type).toBe("password");
    expect(field(view, "API key").placeholder).toBe("Optional");
    expect(view.getByText("Stored only on the BB server.")).toBeTruthy();
    expect(view.queryByRole("button", { name: /Advanced/ })).toBeNull();
    expect(view.queryByText(/Used first in Automatic mode/)).toBeNull();
    // The source is not ready until it has a URL and a model.
    expect(view.getByText("Add an endpoint URL and model to start checking titles.")).toBeTruthy();
    expect((view.getByRole("button", { name: "Save endpoint" }) as HTMLButtonElement).disabled).toBe(true);

    type(field(view, "Endpoint URL"), "https://llm.example.com/v1/chat/completions");
    type(field(view, "Model"), "small-model");
    fireEvent.click(view.getByRole("button", { name: "Save endpoint" }));
    await waitFor(() => expect(view.getByText("Saved")).toBeTruthy());
    expect(update).toHaveBeenLastCalledWith({ customUrl: "https://llm.example.com/v1/chat/completions", customModel: "small-model" });
    // The reply carries fresh readiness, so the warning goes away without a refresh.
    expect(view.queryByText(/to start checking titles/)).toBeNull();
  });

  it("reveals the endpoint fields under Advanced in Automatic mode, without repeating the priority note", async () => {
    const { view, update } = await mount(server({ customUrl: "https://llm.example.com/v1/chat/completions", customModel: "small-model" }));
    const advanced = view.getByRole("button", { name: /Advanced/ });
    expect(advanced.textContent).toBe("AdvancedCustom endpointConfigured");
    fireEvent.click(advanced);
    expect(advanced.getAttribute("aria-expanded")).toBe("true");
    expect(view.getAllByText(/BB Cloud, AI plugins/)).toHaveLength(1);
    expect(field(view, "Endpoint URL").value).toBe("https://llm.example.com/v1/chat/completions");
    expect(field(view, "Model").value).toBe("small-model");
    expect(field(view, "API key").value).toBe("");
    type(field(view, "Model"), "other-model");
    expect(view.getByRole("button", { name: "Reset" })).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: "Reset" }));
    expect(field(view, "Model").value).toBe("small-model");
    expect(view.queryByRole("button", { name: "Reset" })).toBeNull();
    expect(update).not.toHaveBeenCalled();
    fireEvent.click(advanced);
    expect(advanced.getAttribute("aria-expanded")).toBe("false");
    expect(view.queryByLabelText("Endpoint URL")).toBeNull();
  });

  it("distinguishes saved partial settings from a usable endpoint", async () => {
    const { view, source } = await mount(server({ customModel: "tiny" }));
    const advanced = view.getByRole("button", { name: /Advanced/ });
    expect(advanced.textContent).toContain("Incomplete");
    fireEvent.click(advanced);
    expect(view.getByText(/Automatic skips this endpoint/)).toBeTruthy();
    type(source(), "cloud");
    await waitFor(() => expect(view.getByText(/To use this endpoint/)).toBeTruthy());
    type(source(), "custom");
    const warning = await view.findByText("Add an endpoint URL to start checking titles.");
    expect(source().getAttribute("aria-describedby")?.split(" ")).toContain(warning.id);
    expect(field(view, "Model").value).toBe("tiny");
  });

  it("announces pending saves and prevents edits that would be lost on success", async () => {
    const backend = server();
    const { view, source } = await mount(backend);
    let finish!: () => void;
    const pending = () => new Promise<void>((resolve) => { finish = resolve; });
    backend.update.mockImplementationOnce(async () => {
      await pending();
      return { ...defaults, modelSource: "custom" };
    });
    type(source(), "custom");
    await waitFor(() => expect(backend.update).toHaveBeenCalledTimes(1));
    expect(view.getByText("Saving source…")).toBeTruthy();
    expect(source().disabled).toBe(true);
    await act(async () => finish());
    const model = field(view, "Model");
    model.focus();
    expect(document.activeElement).toBe(model);
    type(model, "tiny");
    backend.update.mockImplementationOnce(async () => {
      await pending();
      return { ...defaults, modelSource: "custom", customModel: "tiny" };
    });
    fireEvent.submit(view.getByRole("form"));
    await waitFor(() => expect(backend.update).toHaveBeenCalledTimes(2));
    expect(view.getByRole("form").getAttribute("aria-busy")).toBe("true");
    expect(model.readOnly).toBe(true);
    expect((view.getByText("Saving…") as HTMLButtonElement).disabled).toBe(true);
    await act(async () => finish());
    expect(model.readOnly).toBe(false);
    expect(document.activeElement).toBe(model);
    expect(view.getByText("Add an endpoint URL to start checking titles.")).toBeTruthy();
  });

  it("validates the URL inline and saves nothing while it is malformed", async () => {
    const { view, update } = await mount(server({ modelSource: "custom" }));
    const save = () => view.getByRole("button", { name: "Save endpoint" }) as HTMLButtonElement;
    for (const bad of ["not a url", "http://llm.example.com/v1", "https://user:pass@llm.example.com/v1", "https://llm.example.com/v1?key=1"]) {
      type(field(view, "Endpoint URL"), bad);
      expect(view.getByRole("alert").textContent).toContain("Enter an HTTPS URL");
      expect(field(view, "Endpoint URL").getAttribute("aria-invalid")).toBe("true");
      expect(save().disabled).toBe(true);
    }
    fireEvent.submit(view.getByRole("form", { name: "Custom endpoint" }));
    expect(update).not.toHaveBeenCalled();
    type(field(view, "Endpoint URL"), "http://localhost:11434/v1/chat/completions");
    expect(view.queryByRole("alert")).toBeNull();
    expect(field(view, "Endpoint URL").getAttribute("aria-invalid")).toBe("false");
    expect(save().disabled).toBe(false);
  });

  it("saves, replaces and clears the API key without ever showing it", async () => {
    const { view, update } = await mount(server({ modelSource: "custom", customUrl: "https://llm.example.com/v1/chat/completions", customModel: "small-model" }));
    expect(view.queryByRole("button", { name: "Clear" })).toBeNull();
    expect(view.queryByText("Key saved")).toBeNull();
    type(field(view, "API key"), SECRET);
    fireEvent.click(view.getByRole("button", { name: "Save endpoint" }));
    await waitFor(() => expect(view.getByText("Key saved")).toBeTruthy());
    expect(update).toHaveBeenLastCalledWith({ customUrl: "https://llm.example.com/v1/chat/completions", customModel: "small-model", customApiKey: SECRET });
    // The field is empty again; the page holds no copy of the key.
    expect(field(view, "API key").value).toBe("");
    expect(field(view, "API key").placeholder).toBe("Enter to replace");
    expect(view.container.innerHTML).not.toContain(SECRET);
    expect(view.getByText("Saved")).toBeTruthy();

    fireEvent.click(view.getByRole("button", { name: "Clear" }));
    await waitFor(() => expect(view.queryByText("Key saved")).toBeNull());
    expect(update).toHaveBeenLastCalledWith({ customApiKey: null });
    expect(field(view, "API key").placeholder).toBe("Optional");
    expect(view.queryByRole("button", { name: "Clear" })).toBeNull();
    // Saving the other fields does not send a key.
    type(field(view, "Model"), "other-model");
    fireEvent.click(view.getByRole("button", { name: "Save endpoint" }));
    await waitFor(() => expect(update).toHaveBeenLastCalledWith({ customUrl: "https://llm.example.com/v1/chat/completions", customModel: "other-model" }));
  });

  it("removes the Saved confirmation after a moment", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { view } = await mount(server({ modelSource: "custom" }));
    type(field(view, "Model"), "small-model");
    fireEvent.click(view.getByRole("button", { name: "Save endpoint" }));
    await waitFor(() => expect(view.getByText("Saved")).toBeTruthy());
    await act(async () => { await vi.advanceTimersByTimeAsync(2_100); });
    expect(view.queryByText("Saved")).toBeNull();
  });

  it("saves the interval on blur or Enter and refuses a value outside 1 to 100", async () => {
    const { view, update, interval } = await mount();
    for (const bad of ["0", "101", "1.5", "-4", ""]) {
      type(interval(), bad);
      fireEvent.blur(interval());
      expect(view.getByRole("alert").textContent).toBe("Enter a whole number from 1 to 100");
      expect(interval().getAttribute("aria-invalid")).toBe("true");
    }
    expect(update).not.toHaveBeenCalled();
    type(interval(), "25");
    expect(view.queryByRole("alert")).toBeNull();
    fireEvent.blur(interval());
    await waitFor(() => expect(update).toHaveBeenCalledExactlyOnceWith({ interval: 25 }));
    await waitFor(() => expect(view.getByText("Saved")).toBeTruthy());
    expect(interval().value).toBe("25");
    // The same value is not sent twice.
    type(interval(), "25");
    fireEvent.keyDown(interval(), { key: "Enter" });
    expect(update).toHaveBeenCalledTimes(1);
    type(interval(), "7");
    fireEvent.keyDown(interval(), { key: "Enter" });
    await waitFor(() => expect(update).toHaveBeenLastCalledWith({ interval: 7 }));
    // Escape drops an edit.
    type(interval(), "99");
    fireEvent.keyDown(interval(), { key: "Escape" });
    expect(interval().value).toBe("7");
    expect(update).toHaveBeenCalledTimes(2);
  });

  it("keeps the newest interval when an earlier save answers late", async () => {
    const backend = server();
    const replies: Array<() => void> = [];
    backend.update.mockImplementation((input: SettingsUpdate) => new Promise((resolve) => {
      replies.push(() => resolve({ ...defaults, interval: input.interval ?? defaults.interval }));
    }));
    const { view, interval } = await mount(backend);
    type(interval(), "20");
    fireEvent.blur(interval());
    type(interval(), "30");
    fireEvent.blur(interval());
    // Updates run one after another, so the second waits for the first reply.
    await waitFor(() => expect(replies).toHaveLength(1));
    await act(async () => { replies[0]!(); });
    await waitFor(() => expect(replies).toHaveLength(2));
    expect(interval().value).toBe("30");
    expect(view.getByText("Saving…")).toBeTruthy();
    await act(async () => { replies[1]!(); });
    await waitFor(() => expect(view.getByText("Saved")).toBeTruthy());
    expect(interval().value).toBe("30");
    expect(backend.update.mock.calls.map(([input]) => input)).toEqual([{ interval: 20 }, { interval: 30 }]);
  });

  it("refreshes the sources and shows the note or warning of the selected source only", async () => {
    const backend = server();
    const { view, get, source } = await mount(backend);
    expect([...source().options].map((option) => option.textContent)).toEqual(["Automatic", "Custom endpoint — not ready", "BB Cloud", "Local AI — not ready", "Thread provider"]);
    expect(view.queryByText(/Sign in to Local AI/)).toBeNull();
    fireEvent.change(source(), { target: { value: "plugin:local-ai" } });
    await waitFor(() => expect(view.getByText("Sign in to Local AI.")).toBeTruthy());
    expect(view.getByText("Uses only this source, with no automatic fallback.")).toBeTruthy();
    fireEvent.change(source(), { target: { value: "provider" } });
    await waitFor(() => expect(view.getByText("Starts a hidden helper thread for each check.")).toBeTruthy());

    // A change made elsewhere, such as from the CLI, arrives on refresh.
    backend.set({ modelSource: "cloud", interval: 42, choices: choices.filter(({ id }) => id !== "plugin:local-ai") });
    fireEvent.click(view.getByRole("button", { name: "Refresh sources" }));
    await waitFor(() => expect(source().value).toBe("cloud"));
    expect(get).toHaveBeenCalledTimes(2);
    expect(source().options).toHaveLength(4);
    expect((view.getByLabelText("Recheck interval") as HTMLInputElement).value).toBe("42");
    expect(view.queryByText(/helper thread/)).toBeNull();
    expect((view.getByRole("button", { name: "Refresh sources" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("reports a failed load, a failed save and a removed source, and recovers", async () => {
    const backend = server();
    backend.get.mockRejectedValueOnce(new Error("server busy"));
    const [model, checks] = await sections();
    const Model = model!.component as ComponentType;
    const Checks = checks!.component as ComponentType;
    const view = renderSlot({ component: () => <><Model /><Checks /></> }, {}, { rpc: backend.rpc as never });
    await waitFor(() => expect(view.getAllByRole("alert").map((node) => node.textContent)).toEqual(["Could not load the settings. Refresh to try again."]));
    const source = () => view.getByLabelText("Model source") as HTMLSelectElement;
    expect(source().disabled).toBe(true);
    expect(source().options[0]!.textContent).toBe("Sources unavailable");
    expect((view.getByLabelText("Recheck interval") as HTMLInputElement).disabled).toBe(true);

    fireEvent.click(view.getByRole("button", { name: "Refresh sources" }));
    await waitFor(() => expect(source().value).toBe("automatic"));
    expect(view.queryByRole("alert")).toBeNull();

    backend.update.mockRejectedValueOnce(new Error("Unknown model source"));
    fireEvent.change(source(), { target: { value: "cloud" } });
    await waitFor(() => expect(view.getByRole("alert").textContent).toBe("Could not save the model source. Refresh the list and try again."));
    expect(source().value).toBe("automatic");
    expect(source().disabled).toBe(false);

    backend.update.mockRejectedValueOnce(new Error("disk full"));
    const interval = view.getByLabelText("Recheck interval") as HTMLInputElement;
    type(interval, "12");
    fireEvent.blur(interval);
    await waitFor(() => expect(view.getAllByRole("alert").map((node) => node.textContent)).toContain("Could not save the interval. Try again."));
    // The edit stays in the field for another try.
    expect(interval.value).toBe("12");

    backend.set({ modelSource: "plugin:gone" });
    fireEvent.click(view.getByRole("button", { name: "Refresh sources" }));
    await waitFor(() => expect(view.getByText("Choose another source.")).toBeTruthy());
    expect(source().selectedOptions[0]!.textContent).toBe("Unavailable source");
  });

  it("reports a failed endpoint save and keeps the edits", async () => {
    const backend = server({ modelSource: "custom" });
    const { view } = await mount(backend);
    backend.update.mockRejectedValueOnce(new Error("disk full"));
    type(field(view, "Model"), "small-model");
    type(field(view, "API key"), SECRET);
    fireEvent.click(view.getByRole("button", { name: "Save endpoint" }));
    await waitFor(() => expect(view.getByRole("alert").textContent).toBe("Could not save the custom endpoint. Check the values and try again."));
    expect(field(view, "Model").value).toBe("small-model");
    expect(field(view, "API key").value).toBe(SECRET);
    expect(field(view, "API key").type).toBe("password");
    expect((view.getByRole("button", { name: "Save endpoint" }) as HTMLButtonElement).disabled).toBe(false);
  });
});
