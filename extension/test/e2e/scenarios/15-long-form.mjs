import { join } from "node:path";
export const title = "a long application form of searchable dropdowns, filled from one read, in a background tab and in the one that is showing";
export const rows = "R6.7, R6.10";
export async function run(c) {
  const { assert, check, tool, refused } = c;
  const LONG = "I can start within four weeks of an offer, subject to a notice period with my current employer and to relocation support being agreed in writing beforehand";
  for (const showing of [false, true]) {
    const where = showing ? "the tab that is showing" : "a background tab";
    // with the debugger switch on, a page the agent works in is told it is in front (so its timers run): off, a background tab is really one
    assert((await c.setDebugger(showing)) === (showing ? "on" : "off"), "the switch did not turn");
    const visibility = () => c.inPage(url, "document.visibilityState");
    const url = await c.open(`/e2e/long-form.html?${showing ? "front" : "back"}`);
    const state = async () => JSON.parse(await c.inPage(url, "JSON.stringify({ ...window.state, submitted: window.submitted, renders: window.renders })"));
    if (showing) {
      const line = (await tool("browser_tabs")).text.split("\n").find((l) => l.includes(url));
      const sel = await tool("browser_select_tab", { tab: Number(/^tab (\d+)/.exec(line)[1]), show: true });
      assert(!sel.error, sel.text);
    }
    assert((await visibility()) === (showing ? "visible" : "hidden"), `the page is not ${showing ? "visible" : "hidden"}`);

    // the one read everything below is named from
    const form = (await tool("browser_form_snapshot")).text;
    const tree = (await tool("read_tree")).text;
    const named = (label, nth = 0) => { const l = form.split("\n").filter((x) => x.includes(` "${label}"`))[nth]; assert(l, `no ${label} in the snapshot:\n${form}`); return l.split(" ")[0]; };
    const attach = tree.split("\n").filter((l) => /Button "Attach"/.test(l)).map((l) => /\b(e\d+)\b/.exec(l)[1]);
    assert(attach.length === 2, `two Attach buttons:\n${tree}`);
    const picks = [
      ["Country", 0, "United States", "phone_country", "United States +1"], ["Country", 1, "United States", "country", "United States"],
      ["Location (City)", 0, "Boston, Massachusetts", "city", "Boston, Massachusetts, United States"], ["School", 0, "Example Institute of Technology", "school", "Example Institute of Technology"],
      ["Degree", 0, "Master's", "degree", "Master\u2019s Degree"], ["Discipline", 0, "Computer Science", "discipline", "Computer Science"], ["When can you start?", 0, LONG, "start", LONG],
      ["Are you authorized to work here?", 0, "Yes", "authorized", "Yes"], ["Will you need sponsorship?", 0, "No", "sponsor", "No"], ["How do you identify?", 0, "I don\\u{27}t wish to answer", "gender", ["I don\u2019t wish to answer"]],
      ["How did you hear about us?", 0, "A job board", "source", "A job board"],
    ].map(([label, nth, option, key, wanted]) => ({ id: named(label, nth), label, option, key, wanted }));
    const visa = named("Which visa do you hold?"), first = named("First name"), phone = named("Phone"), note = named("Anything else?");

    await check(`${where}: ${picks.length} dropdowns, two texts before and one after, and two files, all by the names of one read, with no error`, async () => {
      const errors = [], slow = [];
      const call = async (what, name, args) => {
        const t = Date.now(), r = await tool(name, args, 60_000);
        if (r.error) errors.push(`${what}: ${r.text}`);
        slow.push([Date.now() - t, what]);
        return r;
      };
      await call("the texts", "browser_fill", { entries: [{ id: first, value: "Ada" }, { id: phone, value: "555 0100" }] });
      for (const p of picks) await call(p.label, "browser_select_option", { id: p.id, option: p.option });
      assert((await visibility()) === (showing ? "visible" : "hidden"), "the tab was brought up, or hidden, on the way");
      if (!showing) await c.setDebugger(true); // a file is put in its input by the debugger
      await call("the résumé", "browser_upload_file", { id: attach[0], paths: [join(c.uploadDir, "resume.txt")] });
      await call("the cover letter", "browser_upload_file", { id: attach[1], paths: [join(c.uploadDir, "resume.txt")] });
      if (!showing) await c.setDebugger(false);
      await call("the last text", "browser_fill", { id: note, text: "No, thank you" });
      assert(!errors.length, `${errors.length} failed:\n${errors.join("\n")}`);
      slow.sort((a, b) => b[0] - a[0]);
      return `slowest: ${slow.slice(0, 3).map(([ms, w]) => `${w} ${ms} ms`).join(", ")}`;
    });
    await check(`${where}: the form holds exactly what was asked for, each in its own field, and nothing was submitted`, async () => {
      const s = await state();
      for (const p of picks) assert(JSON.stringify(s.pick[p.key]) === JSON.stringify(p.wanted), `${p.key} holds ${JSON.stringify(s.pick[p.key])}, not ${JSON.stringify(p.wanted)}`);
      assert(Object.keys(s.pick).length === picks.length, `something else was chosen too: ${JSON.stringify(s.pick)}`);
      assert(s.text.first_name === "Ada" && s.text.phone === "555 0100" && s.text.note === "No, thank you", JSON.stringify(s.text));
      assert(s.files.resume === "resume.txt" && s.files.cover_letter === "resume.txt", JSON.stringify(s.files));
      assert(s.submitted === 0, "the form was submitted");
      return `the form drew itself ${s.renders} times`;
    });
    await check(`${where}: the question that went away is refused by the name it had, and nothing else is chosen`, async () => {
      const before = await state();
      refused(await tool("browser_select_option", { id: visa, option: "None" }), "not_found");
      assert(JSON.stringify((await state()).pick) === JSON.stringify(before.pick), "something was chosen");
    });
    await check(`${where}: a label several options fit is refused with their labels, one of them works in the next call by the same name, and nothing is left typed`, async () => {
      const city = picks.find((p) => p.key === "city").id;
      const r = await tool("browser_select_option", { id: city, option: "Boston" }, 60_000);
      refused(r, "invalid_input");
      const label = /"(Boston, England[^"]*)"/.exec(r.text)?.[1];
      assert(label, r.text);
      assert((await c.inPage(url, `document.getElementById("city").value + document.querySelectorAll("[role=listbox]").length`)) === "0", "the box was left typed in, or a list open");
      const again = await tool("browser_select_option", { id: city, option: label }, 60_000);
      assert(!again.error && (await state()).pick.city === label, again.text);
    });
    await check(`${where}: an option that is not there is refused with what the list has; the choice made before stays`, async () => {
      const r = await tool("browser_select_option", { id: picks.find((p) => p.key === "discipline").id, option: "Astrology" }, 60_000);
      refused(r, "invalid_input");
      assert(/"Biology"/.test(r.text) && !/"No options"/.test(r.text), r.text);
      assert((await state()).pick.discipline === "Computer Science", "the choice was lost");
    });
    await check(`${where}: pressed by hand, the list opens, read_tree names its options, and pressing one chooses it`, async () => {
      assert(!(await tool("press", { id: picks.find((p) => p.key === "source").id })).error, "press");
      const open = (await tool("read_tree")).text;
      const option = c.refOf(open, "MenuItem", "An event");
      assert(option, `no option in the read:\n${open}`);
      const r = await tool("press", { id: option });
      assert(!r.error && (await state()).pick.source === "An event", r.text);
      assert((await state()).submitted === 0, "the form was submitted");
    });
  }
}
