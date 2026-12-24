import React, { useState } from 'react';
import toast from 'react-hot-toast';
import { useNavigate } from 'react-router-dom';
import { MAX_NAME, rememberedName, rememberName } from '../session';
import AccountBar from '../components/AccountBar';

const Home = () => {
    const navigate = useNavigate();
    const [name, setName] = useState(rememberedName);
    const [creating, setCreating] = useState(false);

    const createInterview = async (event) => {
        event.preventDefault();
        const trimmed = name.trim();
        if (!trimmed) {
            toast.error('Enter your name first');
            return;
        }

        setCreating(true);
        try {
            const response = await fetch('/api/interviews', { method: 'POST' });
            if (!response.ok) throw new Error(`status ${response.status}`);
            const { roomId } = await response.json();
            rememberName(trimmed);
            navigate(`/interview/${roomId}`);
        } catch (error) {
            console.error('Could not create the interview:', error);
            toast.error('Could not create the interview. Try again.');
            setCreating(false);
        }
    };

    return (
        <div className="homePageWrapper">
            <AccountBar />
            <form className="formWrapper" onSubmit={createInterview}>
                <img className="homePageLogo" src="/code-sync.png" alt="Code sync" />
                <h4 className="mainLabel">Start a coding interview</h4>
                <div className="inputGroup">
                    <input
                        type="text"
                        className="inputBox"
                        placeholder="Your name"
                        aria-label="Your name"
                        maxLength={MAX_NAME}
                        value={name}
                        onChange={(event) => setName(event.target.value)}
                    />
                    <button type="submit" className="btn createBtn" disabled={creating}>
                        {creating ? 'Creating…' : 'Create interview'}
                    </button>
                    <span className="createInfo">
                        You get a link to send to your candidate. They join with just their name.
                    </span>
                </div>
            </form>
            <footer className="homeFooter">
                <h4>
                    Built by <a href="https://github.com/yuvrajinbhakti/">Yuvraj Singh Nain</a>
                </h4>
            </footer>
        </div>
    );
};

export default Home;
