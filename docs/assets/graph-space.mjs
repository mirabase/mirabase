// The sample Space behind films/console-graph.gif: a fictional product team (Fernway, building the field-notes app Tern).
// Every person, company and customer here is made up.
//
// Each file is a few short sentences of prose, so that the model (or the stand-in, which copies the first five
// sentences of prose) turns it into a handful of memories: one cluster per file. Some sentences are written in several
// files on purpose. With MIRABASE_MEMORY_DREAMING=on (as on Mirabase Cloud), the same memory from several files is
// one node linked to each of them, which ties the clusters into one map.
//
// `edits` are written after the first pass, as a second version of the same file: the memory of the old sentence is
// replaced by the new one.

const LAUNCH = "The Tern launch is on March 18."
const SIGNAL = "Notes must work with no signal in barns."
const UPLOADS = "Photo uploads stall on weak signal."
const CONFLICTS = "Conflicts keep both versions and ask the user to pick one."
const SYNC_OWNER = "Theo Brandt owns the sync engine."
const PILOT = "Saltmarsh Veterinary is the first paying pilot."
const SCHOOLS = "Schools get half price."
const MAP_OWNER = "Sana Idris owns the map view."
const SIGN_OFF = "Ines Valcourt signs off on the release notes."
const RESIZE = "Photos are resized to 2048 pixels before upload."

export const files = {
  "/team/ines-valcourt.md": `# Ines Valcourt
Ines Valcourt is the product lead for Tern.
She runs the Monday planning call.
${SIGN_OFF}
${LAUNCH}`,
  "/team/theo-brandt.md": `# Theo Brandt
${SYNC_OWNER}
He wrote the offline-first design note.
Theo is on call in the first launch week.
${CONFLICTS}`,
  "/team/sana-idris.md": `# Sana Idris
${MAP_OWNER}
She ran six field interviews with vets in October.
Sana wants one-tap capture on the lock screen.`,
  "/team/ravi-lunden.md": `# Ravi Lunden
Ravi Lunden handles sales for schools and clinics.
${PILOT}
Ravi asked for a team plan with shared notebooks.
${SCHOOLS}`,
  "/team/joon-abara.md": `# Joon Abara
Joon Abara runs support and the help center.
${UPLOADS}
Joon tags every ticket with the screen it came from.`,
  "/decisions/offline-first.md": `# Decision: offline-first sync
Tern stores every note on the device first and syncs later.
${SIGNAL}
${CONFLICTS}
${SYNC_OWNER}`,
  "/decisions/pricing.md": `# Decision: pricing
Tern Pro costs 12 dollars per seat each month.
${SCHOOLS}
The free plan keeps 200 notes and one notebook.`,
  "/decisions/photo-limits.md": `# Decision: photo limits
${RESIZE}
Originals stay on the device until the user deletes them.
${UPLOADS}`,
  "/decisions/tablets-later.md": `# Decision: tablets later
The first release targets phones only.
Android tablets move to the summer release.
${MAP_OWNER}`,
  "/launch/plan.md": `# Launch plan
The Tern launch is on March 4.
The beta closes one week before launch.
${SIGN_OFF}
The press kit goes out the morning of launch.`,
  "/launch/checklist.md": `# Launch checklist
The app store screenshots are ready.
The status page is live.
Billing is tested with the school discount.
${SIGN_OFF}`,
  "/launch/risks.md": `# Launch risks
Sync conflicts on shared notebooks are the biggest risk.
${CONFLICTS}
The map tiles provider caps free requests at 50,000 a day.`,
  "/customers/saltmarsh-veterinary.md": `# Saltmarsh Veterinary
Saltmarsh Veterinary is a group of four rural clinics.
${PILOT}
${SIGNAL}
Their renewal is due in May.`,
  "/customers/copperline-freight.md": `# Copperline Freight
Copperline Freight inspects trailers at three depots.
Inspectors attach up to thirty photos to a note.
${UPLOADS}`,
  "/customers/bellwether-schools.md": `# Bellwether Schools
Bellwether Schools uses Tern for science field trips.
Teachers share one notebook per class.
${SCHOOLS}`,
  "/customers/alder-county-parks.md": `# Alder County Parks
Alder County Parks logs trail damage with Tern.
Rangers pin each note to a map location.
${MAP_OWNER}`,
  "/research/field-interviews.md": `# Field interviews
Vets write notes in the truck after a visit.
Gloves make small buttons hard to press.
${SIGNAL}
Every vet takes photos before writing anything.`,
  "/research/competitor-scan.md": `# Competitor scan
Most field apps need a connection to save a note.
None of them keep full-size photos offline.
Teams pay between 8 and 15 dollars per seat.`,
  "/meetings/2026-02-09.md": `# Planning, February 9
The team cut shared tags from 1.0.
${SYNC_OWNER}
Ravi will ask Copperline Freight for a reference quote.`,
  "/meetings/2026-02-16.md": `# Planning, February 16
The beta has 140 active users across five pilots.
${RESIZE}
Upload complaints dropped after the resize.`,
  "/meetings/2026-02-23.md": `# Planning, February 23
Ines Valcourt moved the launch date.
${LAUNCH}
The help center needs two more articles about sync.`,
  "/support/top-issues.md": `# Top support issues
${UPLOADS}
Users cannot find the export button.
${CONFLICTS}`,
}

/** Second versions: decisions that changed after the first notes were written. */
export const edits = {
  "/launch/plan.md": files["/launch/plan.md"].replace("The Tern launch is on March 4.", LAUNCH),
  "/decisions/pricing.md": files["/decisions/pricing.md"].replace("12 dollars", "14 dollars"),
  "/customers/saltmarsh-veterinary.md": files["/customers/saltmarsh-veterinary.md"].replace("four rural clinics", "five rural clinics"),
}
