import React from 'react';
import languages from '../languages';
import limits from '../limits';
import { RUN_TIMEOUT_SECONDS } from '../runner';

const { LANGUAGES } = languages;

const elsewhere = (language) => LANGUAGES[language]?.runsIn === 'service';

function summary(run) {
    const took = `${Math.round(run.durationMs)} ms`;
    // How long a compiler service allows is its own to decide, and to change.
    if (run.status === 'timeout') return elsewhere(run.language) ? 'Stopped for running too long' : `Stopped after ${RUN_TIMEOUT_SECONDS} seconds`;
    if (run.status === 'error') return `Ended with an error · ${took}`;
    return `Finished · ${took}`;
}

/**
 * What the last run printed, for everybody in the room.
 *
 * The output is a text node. It came from a program somebody in the room
 * wrote, possibly by way of another browser and the server, and at no point is
 * it anything other than characters to show.
 */
const OutputPanel = ({ run, running, language }) => {
    const current = LANGUAGES[language];

    let status = 'Nothing has been run yet';
    if (running) status = `${running.by} is running the code…`;
    else if (run) status = `${LANGUAGES[run.language]?.label ?? run.language} · run by ${run.by} · ${summary(run)}`;

    return (
        <section className="iv-output" aria-label="Output">
            <header className="iv-outputHead">
                <span className="iv-outputTitle">Output</span>
                <span className={`iv-outputStatus${run && !running ? ` is-${run.status}` : ''}`} aria-live="polite">
                    {status}
                </span>
            </header>
            {/* Said before anybody presses Run, and to everybody: it is their code that goes. */}
            {elsewhere(language) && (
                <p className="iv-outputNote">
                    {current.label} is compiled and run by a compiler service, not in this browser. Pressing Run sends the code there.
                    {current.slowToRun ? ` ${current.label} can take up to a minute.` : ''}
                </p>
            )}
            <pre className="iv-outputBody">
                {run ? run.output || '(no output)' : ''}
                {run?.truncated ? `\n… output cut off at ${limits.MAX_RUN_OUTPUT / 1024}K characters` : ''}
            </pre>
        </section>
    );
};

export default OutputPanel;
