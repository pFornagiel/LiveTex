// latexmk decides what to rerun from its database (.fdb_latexmk): the paths the last run read, with their checksums.
// LiveTex changes things that database can't see, and latexmk then reports "up to date" for an outdated PDF:
//  - a fast preview pass (or another engine) overwrites the PDF without latexmk;
//  - an unsaved file is compiled from the shadow dir, and from the project once saved. The path changes, and latexmk
//    neither looks at the new one nor counts the old one going missing as a change;
//  - the same goes for flattened preview images;
//  - options and the latexmkrc change what the engine does, but aren't tracked at all.
// So remember what the outputs were built from, and delete the ones that no longer apply before latexmk runs.
// No vscode imports, so this is unit-testable.
import * as fs from 'fs';
import * as path from 'path';

export interface LatexmkInputs {
  args: string[];
  /** Contents of the project's latexmkrc. */
  latexmkrc?: string;
  /** Unsaved files compiled from the shadow dir (the root always is, so it doesn't count). */
  unsaved: string[];
  /** Images replaced by flattened copies in the shadow dir. */
  flattened: string[];
}

interface State { key: string; flattened: string[]; pdfMtime: number }

/** Deletes outputs latexmk would wrongly keep. Call the returned function once latexmk has run to completion. */
export function dropStaleOutputs(outDir: string, stem: string, inputs: LatexmkInputs): () => void {
  const stateFile = path.join(outDir, `${stem}.livetex.json`);
  const pdf = path.join(outDir, `${stem}.pdf`);
  const key = JSON.stringify([inputs.args, inputs.latexmkrc ?? null, [...inputs.unsaved].sort()]);
  const prev = readState(stateFile);
  fs.rmSync(stateFile, { force: true }); // if this run gets interrupted, the next one starts over

  const sameSetup = prev?.key === key;
  const keepPdf = sameSetup && prev.pdfMtime === mtime(pdf)
    // Originals are always fine to keep; a flattened copy is only fine while it is still in use.
    && prev.flattened.every(f => inputs.flattened.includes(f));
  // Without its database latexmk reruns everything, biber included; without the PDF only the TeX engine.
  if (!sameSetup) fs.rmSync(path.join(outDir, `${stem}.fdb_latexmk`), { force: true });
  if (!keepPdf) fs.rmSync(pdf, { force: true });

  return () => {
    const pdfMtime = mtime(pdf);
    const next: State = keepPdf && prev.pdfMtime === pdfMtime ? prev : { key, flattened: inputs.flattened, pdfMtime };
    fs.writeFileSync(stateFile, JSON.stringify(next));
  };
}

function readState(file: string): State | undefined {
  try {
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    return typeof s?.key === 'string' && Array.isArray(s.flattened) && typeof s.pdfMtime === 'number' ? s : undefined;
  } catch { return undefined; }
}

export function mtime(p: string): number {
  try { return fs.statSync(p).mtimeMs; } catch { return 0; }
}
