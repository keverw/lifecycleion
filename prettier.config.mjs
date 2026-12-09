/** @type {import("prettier").Config} */
export default {
  // Intentionally minimal: rely on Prettier 3 defaults except:
  singleQuote: true, // Use single quotes in JS/TS
  jsxSingleQuote: false, // Keep double quotes in JSX (HTML convention)
  proseWrap: 'never', // Let Markdown prose wrap naturally in the editor/viewer.
};
