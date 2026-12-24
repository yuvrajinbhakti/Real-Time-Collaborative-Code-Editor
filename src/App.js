import './App.css';
import { BrowserRouter, Routes, Route, Navigate, Link, useParams } from 'react-router-dom';
import { Toaster } from 'react-hot-toast';
import Home from './pages/Home';
import InterviewPage from './pages/InterviewPage';
import SignIn from './pages/SignIn';
import Interviews from './pages/Interviews';
import ErrorBoundary from './components/ErrorBoundary';

/** Links to the old address still land somewhere that explains itself. */
function OldRoomAddress() {
    const { roomId } = useParams();
    return <Navigate to={`/interview/${roomId}`} replace />;
}

/** An address nothing is at. It used to be an empty page. */
function NoSuchPage() {
    return (
        <div className="iv-gate">
            <h2>There is nothing at this address</h2>
            <p>Check the link, or start from the beginning.</p>
            <Link className="iv-link" to="/">
                Start a new interview
            </Link>
        </div>
    );
}

/** In place of the whole page, if it cannot be drawn. The code is the server's, and is still there. */
const brokenPage = () => (
    <div className="iv-gate" role="alert">
        <h2>Something on this page went wrong</h2>
        <p>The code in the interview is kept by the server, and reloading will bring it back.</p>
        <button type="button" className="btn createBtn" onClick={() => window.location.reload()}>
            Reload
        </button>
    </div>
);

function App() {
    return (
        <ErrorBoundary fallback={brokenPage}>
            <Toaster position="top-right" />
            <BrowserRouter>
                <Routes>
                    <Route path="/" element={<Home />} />
                    <Route path="/interview/:roomId" element={<InterviewPage />} />
                    <Route path="/sign-in" element={<SignIn />} />
                    <Route path="/interviews" element={<Interviews />} />
                    <Route path="/editor/:roomId" element={<OldRoomAddress />} />
                    <Route path="*" element={<NoSuchPage />} />
                </Routes>
            </BrowserRouter>
        </ErrorBoundary>
    );
}

export default App;
