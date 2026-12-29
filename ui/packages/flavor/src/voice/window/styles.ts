/** Styles for the opt-in Whisper MLX dictation panel, built strictly with OMFP theme tokens. */
export const VOICE_CSS = `@layer omfp-kit {
  .omfp-voice {
    --bbox-line: var(--omfp-rule);
    --bbox-bg: var(--omfp-surface-container-low);
  }

  .omfp-voice__body {
    --bbox-pad-x: var(--omfp-s4);
    display: grid;
    gap: var(--omfp-s2);
    padding-block: var(--omfp-s2) var(--omfp-s3);
  }

  .omfp-voice[data-status="recording"] {
    --bbox-line: color-mix(in oklab, var(--omfp-tertiary) 55%, transparent);
  }

  .omfp-voice[data-status="transcribing"] {
    --bbox-line: color-mix(in oklab, var(--omfp-primary) 50%, transparent);
  }

  .omfp-voice[data-status="error"] {
    --bbox-line: color-mix(in oklab, var(--omfp-error) 50%, transparent);
  }

  .omfp-voice:focus-visible,
  .omfp-voice.is-focus {
    outline: var(--omfp-focus-w) solid var(--omfp-focus-color);
    outline-offset: var(--omfp-focus-off);
  }

  .omfp-voice__meter {
    display: grid;
    align-content: center;
    block-size: 1rem;
  }

  .omfp-voice__meter-track {
    display: block;
    block-size: 0.45rem;
    overflow: hidden;
    border-radius: 999px;
    background: color-mix(in oklab, var(--omfp-on-surface) 10%, transparent);
  }

  .omfp-voice__meter-fill {
    display: block;
    block-size: 100%;
    border-radius: inherit;
    background: linear-gradient(90deg, var(--omfp-grad-end), var(--omfp-tertiary) 38%, var(--omfp-primary));
    transition: inline-size 100ms linear;
  }

  .omfp-voice__message {
    margin: 0;
    font-size: var(--omfp-fs-sm);
    color: var(--omfp-error);
  }

  .omfp-voice__status {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--omfp-s1);
    font-size: var(--omfp-fs-xs);
    color: var(--omfp-on-surface-variant);
  }

  .omfp-voice__dot {
    color: var(--omfp-outline);
  }

  .omfp-voice[data-status="recording"] .omfp-voice__dot {
    color: var(--omfp-tertiary);
  }

  .omfp-voice[data-status="transcribing"] .omfp-voice__dot {
    color: var(--omfp-primary);
  }

  .omfp-voice[data-status="error"] .omfp-voice__dot {
    color: var(--omfp-error);
  }

  .omfp-voice__state {
    color: var(--omfp-on-surface);
  }

  .omfp-voice__elapsed {
    font-variant-numeric: tabular-nums;
    color: var(--omfp-on-surface-variant);
  }

  .omfp-voice__hint {
    display: inline-flex;
    align-items: baseline;
    gap: var(--omfp-s1);
  }

  .omfp-voice__sep {
    color: var(--omfp-rule-strong);
  }

  .omfp-voice__actions {
    display: inline-flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: var(--omfp-s2);
    margin-inline-start: auto;
  }

  .omfp-composer-area > .omfp-voice {
    margin-block-end: var(--omfp-s2);
  }
}
`;
