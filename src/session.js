/**
 * The name somebody is using in this tab.
 *
 * sessionStorage rather than localStorage, so two tabs in one browser can be
 * two people. That is how anybody tries this out, and how an interviewer checks
 * what the candidate will see.
 */
import limits from './limits';

const KEY = 'interview-name';
export const { MAX_NAME } = limits;

export function rememberedName() {
    try {
        return (window.sessionStorage.getItem(KEY) ?? '').slice(0, MAX_NAME);
    } catch {
        return '';
    }
}

export function rememberName(name) {
    try {
        window.sessionStorage.setItem(KEY, name);
    } catch {
        // Storage can be unavailable. The name is still in memory for this page.
    }
}
