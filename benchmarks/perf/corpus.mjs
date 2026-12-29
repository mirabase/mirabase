const projects = ["Atlas", "Beacon", "Cedar", "Drift", "Elm", "Ferry", "Grove", "Harbor"];
const people = ["Ada", "Amir", "Bo", "Devi", "Eli", "Jo", "Lin", "Nia"];
const days = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"];

// Keep the random sequence local to a run. Math.imul makes the 32-bit arithmetic explicit.
function picker(seed) {
  let state = seed;
  return (choices) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return choices[Math.floor((state / 2 ** 32) * choices.length)];
  };
}

// Larger runs extend the same sequence. Generate each document and its retrieval prompts on demand.
export function* corpus(size, seed) {
  if (!Number.isSafeInteger(size) || size <= 0) throw new RangeError("size must be a positive integer");
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) throw new RangeError("seed must be an unsigned 32-bit integer");
  const pick = picker(seed);
  for (let i = 0; i < size; i++) {
    const ticket = `ticket-${String(i + 1).padStart(6, "0")}`;
    const project = pick(projects);
    const reviewer = pick(people);
    const day = pick(days);
    const path = `/bench/${Math.floor(i / 1000)}/${ticket}`;
    const query = `Who reviews ${ticket} for ${project}?`;
    const task = `Summarize the review plan for ${ticket}, including the reviewer and weekday.`;

    // Every 100 files contain 79 notes, 20 conversations and one table.
    if (i % 100 === 2) {
      const body = `ticket,project,step,owner,weekday\n${ticket},${project},review,${reviewer},${day}\n${ticket},${project},archive,Sam,Friday\n`;
      yield { path: path + ".csv", body, contentType: "text/csv", kind: "csv", query, task };
    } else if (i % 5 === 1) {
      const body = `# ${project} handoff\n\nSam: ${query}\n\nLee: ${reviewer} will review it on ${day}.\n`;
      yield { path: path + ".md", body, contentType: "text/markdown", kind: "conversation", query, task };
    } else {
      const body = `# ${project} release plan for ${ticket}\n\n${reviewer} will review the release checklist on ${day}. Record the outcome before rollout.\n`;
      yield { path: path + ".md", body, contentType: "text/markdown", kind: "markdown", query, task };
    }
  }
}
