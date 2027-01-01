/** Styles for the opt-in Whisper MLX dictation line (UI-2194), built strictly with OMFP theme tokens. */
export const VOICE_CSS = `@layer omfp-kit {
  /* As tall as the composer's own small buttons, its ends over theirs. */
  .omfp-voice {
    display: flex;
    flex: none;
    align-items: center;
    gap: var(--omfp-s2);
    min-block-size: var(--omfp-ctl-h-sm);
    padding-inline: var(--omfp-s2);
    font-size: var(--omfp-fs-xs);
  }

  .omfp-composer-area > .omfp-voice {
    margin-block-end: var(--omfp-s2);
  }

  .omfp-voice__level,
  .omfp-voice .omfp-progress__track {
    flex: 1 1 auto;
    min-inline-size: 0;
    block-size: var(--omfp-s2);
  }

  .omfp-voice__level {
    overflow: hidden;
    border-radius: 999px;
    background: color-mix(in oklab, var(--omfp-on-surface) 10%, transparent);
  }

  /* Mirrored, so the accent leads. */
  .omfp-voice__level-fill {
    display: block;
    block-size: 100%;
    border-radius: inherit;
    background: var(--omfp-grad);
    transform: scaleX(-1);
    transition: inline-size 100ms linear;
  }

  /* The kit's progress bar with its label after the track, as the time stands after the level. */
  .omfp-voice > .omfp-progress {
    flex: 1 1 auto;
    flex-direction: row-reverse;
    align-items: center;
    gap: var(--omfp-s2);
  }

  /* Centred by their letters, which their line box is not. */
  .omfp-voice__elapsed,
  .omfp-voice .omfp-progress__head > * {
    text-box: trim-both cap alphabetic;
    font-variant-numeric: tabular-nums;
  }

  .omfp-voice__message {
    flex: 1 1 auto;
    min-inline-size: 0;
    margin: 0;
    overflow-wrap: anywhere;
    color: var(--omfp-error);
  }

  .omfp-voice > .omfp-button {
    flex: none;
  }

  /* An icon alone needs a border that says button. */
  .omfp-voice > .omfp-button[data-variant="secondary"] {
    border-color: var(--omfp-outline);
  }

  /* A finger's targets (UI-205) reach over the edges of the line, which stays as slim. */
  @media (pointer: coarse) {
    .omfp-composer-area > .omfp-voice {
      margin-block-start: var(--omfp-s1);
    }

    .omfp-voice > .omfp-button::after {
      position: absolute;
      inset: calc((var(--omfp-ctl-h-sm) - var(--omfp-touch)) / 2 - var(--omfp-bw));
      content: "";
    }

    .omfp-voice > .omfp-button + .omfp-button {
      margin-inline-start: calc(var(--omfp-touch) - var(--omfp-ctl-h-sm) - var(--omfp-s2));
    }
  }
}
`;
