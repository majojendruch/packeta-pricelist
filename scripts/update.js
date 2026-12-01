#!/usr/bin/env node
// Daily job: look for a new price list / fuel %, parse, run the quality gate, store, write a change report.
//
//   node scripts/update.js [--source sk] [--pdf local.pdf] [--report .tmp/report.md]
//
// --pdf  use a PDF you downloaded yourself instead of fetching it (manual fallback); --url says where it came from.
// In GitHub Actions it also writes step outputs: changed, failed, title.

import { readFileSync, writeFileSync, appendFileSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';
import { parse, validatePriceList, sources, getSource } from '../src/index.js';
import { getText, discoverPdf, downloadFile, isOlderThanKnown, readFuel } from '../src/fetch.js';
import { diffPriceLists, diffToMarkdown } from '../src/diff.js';
import { Store } from '../src/store.js';

const { values } = parseArgs({
  options: {
    source: { type: 'string' },
    pdf: { type: 'string' },
    url: { type: 'string' }, // where the --pdf file came from, recorded in the data
    report: { type: 'string', default: '.tmp/update-report.md' },
    'failure-report': { type: 'string', default: '.tmp/update-failures.md' },
    data: { type: 'string', default: 'data' },
  },
});

// Changes and failures are kept apart: changes become a pull request, failures an issue.
// One source can do both (e.g. a new fuel % stored, while a new PDF failed the checks).
const store = new Store(values.data);
const targets = values.source ? [getSource(values.source)] : sources;
const changes = { sections: [], titles: [] };
const failures = { sections: [], titles: [] };

for (const def of targets) {
  try {
    const result = await updateSource(def);
    if (result.report) changes.sections.push(result.report);
    if (result.title) changes.titles.push(result.title);
    if (result.failureReport) failures.sections.push(result.failureReport);
    if (result.failureTitle) failures.titles.push(result.failureTitle);
  } catch (err) {
    failures.titles.push(`${def.id.toUpperCase()}: update could not run`);
    failures.sections.push(`## ${def.id.toUpperCase()}: the update could not run\n\n\`\`\`\n${err.stack ?? err}\n\`\`\`\n\nUsually the publisher changed its website or the network was down. If it keeps failing, the parser needs a look.`);
  }
}

const write = (file, sections, fallback) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, (sections.join('\n\n---\n\n') || fallback) + '\n');
};
write(values.report, changes.sections, 'Nothing changed.');
write(values['failure-report'], failures.sections, 'No failures.');

const title = changes.titles.join('; ') || 'No changes';
const failureTitle = failures.titles.join('; ');
if (process.env.GITHUB_OUTPUT) {
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    `changed=${changes.titles.length > 0}\nfailed=${failures.titles.length > 0}\ntitle=${title}\nfailure_title=${failureTitle}\n`,
  );
}
console.log([title, failureTitle].filter(Boolean).join(' | ') + `\n(reports: ${values.report}, ${values['failure-report']})`);

async function updateSource(def) {
  const name = def.id.toUpperCase();
  const state = store.state(def.id);
  const html = await getText(def.discovery.page ?? def.fuel.url);
  const out = { report: null, title: null, failureReport: null, failureTitle: null };
  const notes = [];

  // 1. Fuel surcharge (monthly). Prices stay usable without it, but a missed month means shops
  //    charge the old % - so an unreadable fuel sentence is reported as a failure (an issue).
  let fuel = null;
  let fuelError = null;
  try {
    fuel = readFuel(html, def.fuel);
  } catch (err) {
    fuelError = err.message;
  }
  const history = store.fuel(def.id);
  const lastFuel = history.at(-1);
  if (fuel && (lastFuel?.validFrom !== fuel.validFrom || lastFuel?.pct !== fuel.pct)) {
    store.saveFuel(def.id, [...history.filter((h) => h.validFrom !== fuel.validFrom), { ...fuel, fetchedAt: new Date().toISOString() }]);
    notes.push(`Fuel surcharge from ${fuel.validFrom}: **${fuel.pct} %** (previous: ${lastFuel ? `${lastFuel.pct} %` : 'none'})`);
    out.title = `${name}: fuel surcharge ${fuel.pct} % from ${fuel.validFrom}`;
  }

  // 2. Price list PDF: download only when the file stamp changed.
  let head = null;
  let bytes = null;
  let sha256 = null;
  if (values.pdf) {
    bytes = readFileSync(values.pdf);
    sha256 = createHash('sha256').update(bytes).digest('hex');
  } else {
    head = await discoverPdf(def.discovery, html);
    if (isOlderThanKnown(head, state.pdf)) {
      console.log(`${name}: the pricing page only links an older price list (${head.url}); keeping the one we have.`);
      head = null;
    }
    const sameStamp = state.pdf && head?.url === state.pdf.url && head.etag === state.pdf.etag && head.size === state.pdf.size;
    if (head && !sameStamp) ({ bytes, sha256 } = await downloadFile(head.url, head.size));
  }

  if (bytes && sha256 !== state.pdf?.sha256) {
    const previous = store.newest(def.id);
    const meta = { url: head?.url ?? values.url, sha256, etag: head?.etag, lastModified: head?.lastModified, fetchedAt: new Date().toISOString() };
    const priceList = await parse(bytes, {
      source: def.id,
      meta: Object.fromEntries(Object.entries(meta).filter(([, v]) => v != null)), // a manual PDF has no url/etag
    });
    const check = validatePriceList(priceList, { previous });
    if (!check.valid) {
      out.failureTitle = `${name}: new price list failed the quality checks`;
      out.failureReport = [
        `## ${name}: a new price list was found, but it did NOT pass the quality checks`,
        '',
        'Nothing was published; the previous prices stay live. The PDF layout probably changed and the parser needs an update.',
        '',
        `Source: ${head?.url ?? values.pdf} (valid from ${priceList.source.validFrom ?? 'unknown'})`,
        '',
        '### Errors',
        ...check.errors.map((e) => `- ${e}`),
        ...(check.warnings.length ? ['', '### Warnings', ...check.warnings.map((w) => `- ${w}`)] : []),
      ].join('\n');
      // Keep the old file stamp so tomorrow's run tries again; anything already stored
      // (a new fuel %) still goes out as a normal change.
      if (out.title) out.report = [`# ${name}`, '', ...notes].join('\n');
      if (fuelError) addFuelFailure(out, name, fuelError, lastFuel);
      return out;
    }
    store.savePriceList(def.id, priceList, bytes);
    const diff = diffPriceLists(previous, priceList);
    notes.unshift(diffToMarkdown(diff, { sourceName: name }));
    if (check.warnings.length) notes.push('### Warnings (published anyway)', ...check.warnings.map((w) => `- ${w}`));
    out.title = [`${name}: price list valid from ${priceList.source.validFrom}`, out.title?.replace(`${name}: `, '')].filter(Boolean).join(', ');
  }

  // 3. Remember the file stamp (also when the file was re-uploaded unchanged).
  if (head || sha256) {
    store.saveState(def.id, {
      pdf: { url: head?.url ?? state.pdf?.url ?? null, etag: head?.etag ?? null, lastModified: head?.lastModified ?? null, size: head?.size ?? bytes?.length ?? null, sha256: sha256 ?? state.pdf?.sha256 },
    });
  }

  if (out.title) out.report = [`# ${name}`, '', ...notes].join('\n');
  if (fuelError) addFuelFailure(out, name, fuelError, lastFuel);
  return out;
}

function addFuelFailure(out, name, message, lastFuel) {
  const report = [
    `## ${name}: the fuel surcharge could not be read from the pricing page`,
    '',
    `The API keeps serving the last known value (${lastFuel ? `${lastFuel.pct} % from ${lastFuel.validFrom}` : 'none'}), which may be out of date.`,
    'Usually the publisher reworded the sentence; the pattern in src/sources/registry.js needs an update.',
    '',
    `Error: ${message}`,
  ].join('\n');
  out.failureTitle = [out.failureTitle, `${name}: current fuel surcharge could not be read`].filter(Boolean).join('; ');
  out.failureReport = [out.failureReport, report].filter(Boolean).join('\n\n');
}
