import React from 'react';
import Avatar from 'react-avatar';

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
                <Avatar name={username} size={44} round="12px" />
            </span>
            <span className="userName">{username}</span>
            {isHost && <span className="iv-hostBadge">Interviewer</span>}
        </div>
    );
};

export default Client;
