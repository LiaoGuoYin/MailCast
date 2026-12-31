// Server-side suites opt into `@vitest-environment node` and have no window.
if (typeof window !== 'undefined' && window.happyDOM) {
  window.happyDOM.settings.disableJavaScriptEvaluation = true;
  window.happyDOM.settings.disableJavaScriptFileLoading = true;
  window.happyDOM.settings.disableCSSFileLoading = true;
}
