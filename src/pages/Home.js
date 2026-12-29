import React, { useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { useNavigate } from 'react-router-dom';
import { MAX_NAME, rememberedName, rememberName } from '../session';
import { jsonOrNull } from '../api';
import AccountBar from '../components/AccountBar';
import Brand from '../components/Brand';
import RoomPreview from '../components/RoomPreview';
import './Home.css';

// What the room has, said of this server as it is: nothing here is promised
// for later, and what does not run yet is said not to.
const IN_THE_ROOM = [
    ['One link, no accounts', 'Send the link. Your candidate types a name and is in the room with you.'],
    ['One editor for both of you', 'You type in the same code and see each other’s cursors as you go.'],
    ['Code that runs', 'JavaScript and Python run in the browser, at the press of a button. Java, C++ and Go are highlighted but do not run yet.'],
    ['A question to set', 'Ten questions with starter code, or write your own. It sits beside the editor.'],
    ['Notes only you see', 'Notes as it happens, a scorecard of four criteria and a verdict, and a summary to copy out.'],
    ['Playback', 'How the code was written, what was pasted, and when the candidate left the page. Everybody in the room is told it is recorded.'],
];

const AI_REVIEW = ['An AI second reading', 'A model’s review of the code, scored in four parts, for the interviewer only.'];

const Home = () => {
    const navigate = useNavigate();
    const [name, setName] = useState(rememberedName);
    const [creating, setCreating] = useState(false);
    // Said only where it is so: a server with no key for it makes no reviews.
    const [reviews, setReviews] = useState(false);

    useEffect(() => {
        let here = true;
        jsonOrNull('/api/ai-review/status').then((status) => {
            if (here) setReviews(status?.data?.enabled === true);
        });
        return () => {
            here = false;
        };
    }, []);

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
        <div className="home">
            <header className="home-top">
                <Brand />
                <AccountBar />
            </header>

            <main className="home-main">
                <div className="home-hero">
                    <div className="home-pitch">
                        <h1>
                            Run a coding interview from <em>one link</em>.
                        </h1>
                        <p className="home-lede">
                            A shared editor that runs the code, with a question to set, private notes and a recording to play back afterwards.
                        </p>
                        <form className="home-start" onSubmit={createInterview}>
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
                        </form>
                        <p className="home-startNote">No sign-up and nothing to install. You get a link to send to your candidate, who joins with just their name.</p>
                    </div>
                    <RoomPreview />
                </div>

                <section className="home-what" aria-labelledby="home-what-heading">
                    <h2 id="home-what-heading">What is in the room</h2>
                    <dl>
                        {(reviews ? [...IN_THE_ROOM, AI_REVIEW] : IN_THE_ROOM).map(([what, more]) => (
                            <div key={what}>
                                <dt>{what}</dt>
                                <dd>{more}</dd>
                            </div>
                        ))}
                    </dl>
                </section>
            </main>

            <footer className="home-foot">
                Built by <a href="https://github.com/yuvrajinbhakti/">Yuvraj Singh Nain</a>
            </footer>
        </div>
    );
};

export default Home;
