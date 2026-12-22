import React from 'react';
import Avatar from 'react-avatar';

const Client = ({ username, isHost }) => {
    return (
        <div className="client">
            <Avatar name={username} size={44} round="12px" />
            <span className="userName">{username}</span>
            {isHost && <span className="iv-hostBadge">Interviewer</span>}
        </div>
    );
};

export default Client;
