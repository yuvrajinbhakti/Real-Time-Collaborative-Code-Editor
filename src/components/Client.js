import React from 'react';

/*
 * A person's picture: their initials, on a colour that goes with their name.
 *
 * A package used to draw it, and a seventh of the room's script was that
 * package and the old browsers it carried its own copies of the language
 * for. The colours, and the way one is chosen, are the package's, so that
 * nobody's picture changed when it went.
 */
const FACE_COLOURS = ['#d73d32', '#7e3794', '#4285f4', '#67ae3f', '#d61a7f', '#ff4080'];

/** The same colour for the same name, every time and on everybody's page. */
function faceColour(name) {
    const codes = [...name].map((letter) => letter.charCodeAt(0));
    const many = FACE_COLOURS.length;
    const step = (codes.length % (many - 1)) + 1;
    const shift = codes.reduce((sum, code) => sum + code, 0) % many;
    let at = codes[0] % many;
    for (let i = 0; i < codes.length; i++) at = (step * at + shift) % many;
    return FACE_COLOURS[at] ?? FACE_COLOURS[0];
}

/** The first letter of each word, and of no more than three: that is what fits. */
const initials = (name) =>
    name
        .split(/\s/)
        .map((word) => [...word][0])
        .filter(Boolean)
        .slice(0, 3)
        .join('')
        .toUpperCase();

/**
 * @param {string|null} colour  the colour their cursor is drawn in, ringed
 *   round their picture so a cursor can be told to be theirs
 */
const Client = ({ username, isHost, colour = null }) => {
    return (
        <div className="client">
            <span
                className={colour ? 'client-face is-ringed' : 'client-face'}
                style={colour ? { '--cursor': colour } : undefined}
                title={colour ? `${username}’s cursor is this colour` : undefined}
            >
                {/* The name is said beside it. */}
                <span className="client-initials" style={{ background: faceColour(username) }} aria-hidden="true">
                    {initials(username)}
                </span>
            </span>
            <span className="userName">{username}</span>
            {isHost && <span className="iv-hostBadge">Interviewer</span>}
        </div>
    );
};

export default Client;
