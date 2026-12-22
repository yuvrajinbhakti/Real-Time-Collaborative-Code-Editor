import './App.css';
import { BrowserRouter, Routes, Route, Navigate, useParams } from 'react-router-dom';
import { Toaster } from 'react-hot-toast';
import Home from './pages/Home';
import InterviewPage from './pages/InterviewPage';

/** Links to the old address still land somewhere that explains itself. */
function OldRoomAddress() {
    const { roomId } = useParams();
    return <Navigate to={`/interview/${roomId}`} replace />;
}

function App() {
    return (
        <>
            <Toaster position="top-right" />
            <BrowserRouter>
                <Routes>
                    <Route path="/" element={<Home />} />
                    <Route path="/interview/:roomId" element={<InterviewPage />} />
                    <Route path="/editor/:roomId" element={<OldRoomAddress />} />
                </Routes>
            </BrowserRouter>
        </>
    );
}

export default App;
