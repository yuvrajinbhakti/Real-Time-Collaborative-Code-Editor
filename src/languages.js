/**
 * The languages an interview can be held in.
 *
 * CommonJS, and under src/, for the same reason as Actions.js: the server
 * validates a language change against this list and the browser draws the
 * picker from it, and two copies of a list like this are two lists within a
 * month.
 *
 * `mode` is the CodeMirror mode, and `indentUnit` and `indentWithTabs` are its
 * options of the same names. `runsIn` says where a program in it is run.
 * JavaScript and Python run in the `browser` of whoever pressed Run, in a
 * sandbox, with no server involved. The others need a compiler, which a
 * browser has not got: they go to a compiler `service`, by way of this
 * server. See compiler-service.js for which, and for what is sent.
 * `slowToRun` is for one the service takes most of a minute over, which the
 * page says before anybody waits for it.
 * `prewarm` says the language is slow enough to start that the browser starts
 * it before anybody presses Run.
 *
 * `starter` is what a new room opens with, and what the editor swaps in when
 * the language changes while the previous starter is still untouched. Once
 * anybody has typed, a language change leaves the text alone.
 */
const LANGUAGES = {
    javascript: {
        label: 'JavaScript',
        mode: 'javascript',
        extension: 'js',
        indentUnit: 2,
        indentWithTabs: false,
        runsIn: 'browser',
        prewarm: false,
        starter: [
            '// Write your solution here, then press Run.',
            '',
            'function solve(input) {',
            '  return input;',
            '}',
            '',
            "console.log(solve('hello'));",
            '',
        ].join('\n'),
    },
    python: {
        label: 'Python',
        mode: 'python',
        extension: 'py',
        indentUnit: 4,
        indentWithTabs: false,
        runsIn: 'browser',
        prewarm: true,
        starter: [
            '# Write your solution here, then press Run.',
            '',
            'def solve(value):',
            '    return value',
            '',
            '',
            'print(solve("hello"))',
            '',
        ].join('\n'),
    },
    java: {
        label: 'Java',
        mode: 'text/x-java',
        extension: 'java',
        indentUnit: 4,
        indentWithTabs: false,
        runsIn: 'service',
        prewarm: false,
        starter: [
            '// Write your solution here.',
            '',
            'public class Main {',
            '    public static void main(String[] args) {',
            '        System.out.println("hello");',
            '    }',
            '}',
            '',
        ].join('\n'),
    },
    cpp: {
        label: 'C++',
        mode: 'text/x-c++src',
        extension: 'cpp',
        indentUnit: 4,
        indentWithTabs: false,
        runsIn: 'service',
        prewarm: false,
        starter: [
            '// Write your solution here.',
            '',
            '#include <iostream>',
            '',
            'int main() {',
            '    std::cout << "hello" << std::endl;',
            '    return 0;',
            '}',
            '',
        ].join('\n'),
    },
    go: {
        label: 'Go',
        mode: 'go',
        extension: 'go',
        indentUnit: 4,
        indentWithTabs: true,
        runsIn: 'service',
        slowToRun: true,
        prewarm: false,
        starter: [
            '// Write your solution here.',
            '',
            'package main',
            '',
            'import "fmt"',
            '',
            'func main() {',
            '\tfmt.Println("hello")',
            '}',
            '',
        ].join('\n'),
    },
};

const DEFAULT_LANGUAGE = 'javascript';

/**
 * What the editor opens with: the question's own starter for the language if
 * it has one, and the language's otherwise. Both sides ask this, the server to
 * open a room and the browser to tell whether anybody has typed yet.
 */
const starterFor = (language, question) => question?.starters?.[language] ?? LANGUAGES[language].starter;

/** Every text the editor may put in by itself while a question is set: its starter in each language. */
const startersFor = (question) => Object.keys(LANGUAGES).map((language) => starterFor(language, question));

module.exports = { LANGUAGES, DEFAULT_LANGUAGE, starterFor, startersFor };
