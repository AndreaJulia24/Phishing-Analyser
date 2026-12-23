// Tranco top list -> server/data/known_domains.txt (used by feature P12).
//
// Usage (from the project root):
//   node server/scripts/build_known_domains.js
//
// Input:   machine_learning/data/raw/tranco/top-1m.csv   (https://tranco-list.eu, "rank,domain" rows)


const fs = require('fs');
const path = require('path');

const TOP = 100000;
const INPUT = path.join(__dirname, '..', '..', 'machine_learning', 'data', 'raw', 'tranco', 'top-1m.csv');
const OUTPUT = path.join(__dirname, '..', 'data', 'known_domains.txt');

const domains = fs.readFileSync(INPUT, 'utf8')
    .split(/\r?\n/)
    .map(line => line.split(',')[1])
    // Anyone can register a name under com.ru, co.de and similar, so these are not real sites
    .filter(domain => domain && !/^(co|com|net|org)\.[a-z]{2}$/.test(domain))
    .slice(0, TOP);

fs.writeFileSync(OUTPUT, domains.join('\n') + '\n');
console.log(`Saved: ${OUTPUT} (${domains.length} domains)`);
