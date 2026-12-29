import React from 'react';

/**
 * The product's mark and name.
 *
 * The mark is the left end of the old logo, shown through a window that wide:
 * the rest of that picture is the name and "Realtime collaboration" under it,
 * which is what this was before it was an interview room. The name is text,
 * so it is read out, selected and scaled like the page around it.
 */
const Brand = ({ className = '' }) => (
    <span className={`brand ${className}`.trim()}>
        <span className="brand-mark">
            <img src="/code-sync.png" alt="" />
        </span>
        Code sync
    </span>
);

export default Brand;
