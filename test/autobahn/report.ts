import { readFileSync } from 'node:fs';


type CaseResult = {
    behavior: string;
    behaviorClose: string;
};


const BAD = new Set(['FAILED', 'WRONG CODE', 'UNCLEAN']);

const PATH = process.argv[2] ?? '';


function main(): void {
    let report = JSON.parse(readFileSync(PATH, 'utf8')) as Record<string, Record<string, CaseResult>>,
        agents = Object.keys(report).sort(),
        failed = agents.length === 0;

    if (failed) {
        console.log(`Autobahn: no results in ${PATH}`);
    }

    for (let agent of agents) {
        let cases = report[agent],
            failures: string[] = [],
            ids = Object.keys(cases).sort();

        for (let id of ids) {
            let { behavior, behaviorClose } = cases[id];

            if (BAD.has(behavior) || BAD.has(behaviorClose)) {
                failures.push(`${id}: behavior=${behavior} close=${behaviorClose}`);
            }
        }

        failed ||= failures.length > 0 || ids.length === 0;
        console.log(`Autobahn (${agent}): ${ids.length - failures.length} passed, ${failures.length} failed of ${ids.length}`);

        for (let failure of failures) {
            console.log(`  FAIL ${failure}`);
        }
    }

    process.exit(failed ? 1 : 0);
}


main();
