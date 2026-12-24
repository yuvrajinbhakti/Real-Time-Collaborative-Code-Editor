import React from 'react';
import { Link } from 'react-router-dom';
import toast from 'react-hot-toast';
import { signOut, useAccount } from '../account';

/**
 * Who is signed in, and the way in or out. Draws nothing where the site has
 * no accounts, so a deployment without them looks as it always did.
 */
const AccountBar = () => {
    const { enabled, account, refresh } = useAccount();
    if (!enabled) return null;

    const leave = async () => {
        if (!(await signOut())) toast.error('Could not sign out. Try again.');
        refresh();
    };

    return (
        <nav className="accountBar" aria-label="Account">
            {account ? (
                <>
                    <span className="accountBar-who">{account.email}</span>
                    <Link className="accountBar-action" to="/interviews">
                        Your interviews
                    </Link>
                    <button type="button" className="accountBar-action" onClick={leave}>
                        Sign out
                    </button>
                </>
            ) : (
                <Link className="accountBar-action" to="/sign-in">
                    Sign in
                </Link>
            )}
        </nav>
    );
};

export default AccountBar;
