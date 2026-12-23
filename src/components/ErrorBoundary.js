import React from 'react';

/**
 * Where a part of the page that fails to draw stops, instead of taking the
 * whole page with it.
 *
 * There was none anywhere, and React's answer to an error while drawing is to
 * remove everything: one reply from a model in a shape nobody expected, and
 * the room, the editor and the code in it were a blank page. `fallback` is
 * what is shown in place of whatever is inside; it is called with a function
 * that tries drawing it again.
 */
class ErrorBoundary extends React.Component {
    state = { failed: false };

    static getDerivedStateFromError() {
        return { failed: true };
    }

    componentDidCatch(error, info) {
        console.error('[page] could not be drawn:', error, info?.componentStack);
    }

    retry = () => this.setState({ failed: false });

    render() {
        return this.state.failed ? this.props.fallback(this.retry) : this.props.children;
    }
}

export default ErrorBoundary;
