import React from 'react';
import languages from '../languages';
import limits from '../limits';
import { RUN_TIMEOUT_SECONDS } from '../runner';

const { LANGUAGES } = languages;

function summary(run) {
    const took = `${Math.round(run.durationMs)} ms`;
    if (run.status === 'timeout') return `Stopped after ${RUN_TIMEOUT_SECONDS} seconds`;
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
            {!current.runnable && (
                <p className="iv-outputNote">
                    {current.label} cannot be run here yet. JavaScript and Python run in the browser.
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
