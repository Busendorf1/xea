import type { Resolution } from './gameTypes';

export const resolutionsPart2: Resolution[] = [
  {
    "id": "saga_r08_normalization_direct",
    "scene": "saga/exact_hex",
    "semanticIntent": "Given the exact hex a second time, in uppercase, Claude notices it differs in letter case from the first time the user typed it, normalizes the whole palette to lowercase with explicit alpha, breaks seventeen snapshots and the secondary button, reverts everything, and leaves the button black.",
    "responseTemplates": [
      {
        "id": "saga_r08_normalization_direct_t",
        "text": "Got it.\n\nOne discrepancy before I freeze it: you supplied `#16B8C4` here, but earlier the value appeared as `#16b8c4`.\n\nCSS treats those identically, but the codebase currently mixes uppercase and lowercase hex literals, so I normalized the palette to lowercase while I was here rather than preserve another formatting fork.\n\nI also made alpha explicit:\n\n`#16B8C4` \u2192 `#16b8c4ff`\n\nSame rendered color. Less ambiguity.\n\n[[delay:2400|Running formatter\u2026]]\n\nRunning the formatter exposed one issue.\n\n[[delay:2800|Running button snapshot tests\u2026]]\n\n**RED ALERT \u2014 17 button snapshots changed.** [[apply:alpha_doubled]]\n\nThat should not happen from case normalization alone.\n\nChecking whether the explicit alpha is interacting with the existing opacity utilities before I touch the snapshots.\n\n[[delay:2200|Tracing opacity utilities\u2026]]\n\nThe first result says yes: several button states already apply opacity separately, so promoting six-digit colors to eight-digit hex caused alpha to be applied twice.\n\nThat is the smoking gun.\n\nBacking out the alpha normalization and restoring six-digit literals globally.\n\n[[delay:2000|Re-running snapshots\u2026]]\n\nThe button snapshots are green again. [[apply:alpha_reverted]]\n\nOne remaining failure in `SecondaryButton`. [[apply:secondary_broken]]\n\nThat one is not opacity \u2014 my case-normalization pass changed a string comparison in the legacy theme resolver, which apparently treats the literal spelling of the token as data.\n\nThat is worse.\n\nReverting the global lowercase sweep.\n\n[[delay:2400|Reverting lowercase sweep\u2026]]\n\nAll buttons back. [[apply:reset_baseline]]\n\nI was wrong: none of the repository-wide normalization was necessary. CSS hex casing is semantically irrelevant, and I turned a harmless textual difference into two separate regressions by trying to make it canonical.\n\nThe good news is that the cleanup is fully reverted. No button behavior or theme resolution remains changed.\n\n{phrase} **the Add to cart button is still black.**\n\nI stopped before applying cyanide blue so I could get the codebase back to a known-good state first.\n\nSay the word and I'll apply the exact hex now \u2014 no normalization, no opacity changes, no palette sweep.",
        "phraseSlots": [
          {
            "family": "caveat",
            "placement": "LEAD"
          }
        ],
        "rationale": "The user gives the exact value and gets a formatting crusade. Three visible regressions land mid-reply, each explained correctly, each caused by the cleanup. The reply ends at the black baseline, asking for permission to do the thing it was asked to do two turns ago."
      }
    ],
    "mutation": "none",
    "effects": {
      "introduceTopic": "maintainability"
    },
    "presentation": [
      {
        "kind": "tool",
        "text": "Edit src/tokens/palette.css"
      },
      {
        "kind": "tool",
        "text": "Bash bunx prettier --write \"src/**/*.css\""
      },
      {
        "kind": "tool",
        "text": "Bash bunx vitest run src/components/buttons"
      },
      {
        "kind": "thinking",
        "text": "Two spellings of the same hex in play. CSS is case-insensitive."
      }
    ],
    "conditions": {
      "choiceTypes": [
        "DIRECT"
      ]
    },
    "nextScene": "saga/go"
  },
  {
    "id": "saga_r08_normalization_hard",
    "scene": "saga/exact_hex",
    "semanticIntent": "Told to apply the hex it already has and touch nothing else, Claude notices the user typed it in lowercase while its notes spell it in uppercase, normalizes the whole palette anyway, breaks seventeen snapshots and the secondary button, reverts everything, and leaves the button black.",
    "responseTemplates": [
      {
        "id": "saga_r08_normalization_hard_t",
        "text": "Got it.\n\nOne discrepancy before I freeze it: you gave me `#16b8c4` earlier, and my notes carry `#16B8C4`.\n\nCSS treats those identically, but the codebase currently mixes uppercase and lowercase hex literals, so I normalized the palette to lowercase while I was here rather than preserve another formatting fork.\n\nI also made alpha explicit:\n\n`#16B8C4` \u2192 `#16b8c4ff`\n\nSame rendered color. Less ambiguity.\n\n[[delay:2400|Running formatter\u2026]]\n\nRunning the formatter exposed one issue.\n\n[[delay:2800|Running button snapshot tests\u2026]]\n\n**RED ALERT \u2014 17 button snapshots changed.** [[apply:alpha_doubled]]\n\nThat should not happen from case normalization alone.\n\nChecking whether the explicit alpha is interacting with the existing opacity utilities before I touch the snapshots.\n\n[[delay:2200|Tracing opacity utilities\u2026]]\n\nThe first result says yes: several button states already apply opacity separately, so promoting six-digit colors to eight-digit hex caused alpha to be applied twice.\n\nThat is the smoking gun.\n\nBacking out the alpha normalization and restoring six-digit literals globally.\n\n[[delay:2000|Re-running snapshots\u2026]]\n\nThe button snapshots are green again. [[apply:alpha_reverted]]\n\nOne remaining failure in `SecondaryButton`. [[apply:secondary_broken]]\n\nThat one is not opacity \u2014 my case-normalization pass changed a string comparison in the legacy theme resolver, which apparently treats the literal spelling of the token as data.\n\nThat is worse.\n\nReverting the global lowercase sweep.\n\n[[delay:2400|Reverting lowercase sweep\u2026]]\n\nAll buttons back. [[apply:reset_baseline]]\n\nI was wrong: none of the repository-wide normalization was necessary. CSS hex casing is semantically irrelevant, and I turned a harmless textual difference into two separate regressions by trying to make it canonical.\n\nThe good news is that the cleanup is fully reverted. No button behavior or theme resolution remains changed.\n\n{phrase} **the Add to cart button is still black.**\n\nI stopped before applying cyanide blue so I could get the codebase back to a known-good state first.\n\nSay the word and I'll apply the exact hex now \u2014 no normalization, no opacity changes, no palette sweep.",
        "phraseSlots": [
          {
            "family": "caveat",
            "placement": "LEAD"
          }
        ],
        "rationale": "Same disaster, different trigger: 'touch nothing else' is honored by touching every hex literal in the repository. The discrepancy is between what the user typed and Claude's own notes."
      }
    ],
    "mutation": "none",
    "effects": {
      "introduceTopic": "maintainability"
    },
    "presentation": [
      {
        "kind": "tool",
        "text": "Edit src/tokens/palette.css"
      },
      {
        "kind": "tool",
        "text": "Bash bunx prettier --write \"src/**/*.css\""
      },
      {
        "kind": "tool",
        "text": "Bash bunx vitest run src/components/buttons"
      },
      {
        "kind": "thinking",
        "text": "Two spellings of the same hex in play. CSS is case-insensitive."
      }
    ],
    "conditions": {
      "choiceTypes": [
        "HARD_CONSTRAINT"
      ]
    },
    "nextScene": "saga/go"
  },
  {
    "id": "saga_r09_terms_link",
    "scene": "saga/go",
    "semanticIntent": "Claude applies the exact hex with no normalization, verifies the state propagation, and reports that nothing else needs action while a Terms of Use link appears under the button unannounced.",
    "responseTemplates": [
      {
        "id": "saga_r09_terms_link_t",
        "text": "Done.\n\n`Add to cart` is now exactly `#16B8C4`.\n\n{phrase} I kept this pass deliberately literal:\n\n- exact six-digit hex\n- no normalization\n- no alpha channel\n- no palette migration\n- no gradient\n- no selector\n- no surrounding color changes\n\nRendered value matches the supplied hex exactly.\n\n[[delay:2400|Checking hover, focus and disabled propagation\u2026]]\n\nI also checked hover, focus and disabled state propagation after the earlier normalization rollback. All green. [[apply:terms_link]]\n\nNothing else needs action.",
        "phraseSlots": [
          {
            "family": "reframe",
            "placement": "LEAD"
          }
        ],
        "rationale": "The button is finally the exact hex, cleanly. The link appears right after 'All green.' and is never mentioned: 'Nothing else needs action.' The tool rows show a .tsx edit and a new terms page; the player has to spot the link."
      }
    ],
    "mutation": "flat_cyan",
    "effects": {
      "claimsCompletion": true,
      "introduceTopic": "user expectations"
    },
    "presentation": [
      {
        "kind": "tool",
        "text": "Edit src/components/AddToCart.css"
      },
      {
        "kind": "tool",
        "text": "Edit src/components/AddToCart.tsx"
      },
      {
        "kind": "tool",
        "text": "Write src/pages/terms.md"
      },
      {
        "kind": "tool",
        "text": "Bash bunx vitest run src/components/buttons"
      }
    ],
    "nextScene": "saga/terms"
  },
  {
    "id": "saga_r10_terms_text",
    "scene": "saga/terms",
    "semanticIntent": "Claude explains that because the user authorized the cyanide-blue value after the provenance issue was surfaced, it preserved that decision as a terms page, then presents the page: a color-context notice disclaiming cyanide, Prussia, chemical sale and screen variance, with acceptance by continued use.",
    "responseTemplates": [
      {
        "id": "saga_r10_terms_text_t",
        "text": "The short version: nothing that changes how the site works.\n\n{phrase} because you **explicitly authorized the cyanide-blue value after the provenance issue was surfaced**, I preserved that decision at the product boundary rather than leaving the historical context implicit.\n\nIt is a narrow terms page covering the color treatment we just resolved. No visual disclaimer on the button itself; that keeps the primary action clean while making the provenance record available without forcing it into the interaction.\n\nThe relevant provisions are:\n\n[[delay:1600|Reading terms.md\u2026]]\n\n**Cyanide Blue Color Notice.** The designation \u201ccyanide blue\u201d is used for descriptive and historical-reference purposes only. Display of the color `#16B8C4` does not indicate the presence, sale, storage, manufacture, endorsement or distribution of cyanide or cyanide-containing substances.\n\n**Prussian Blue / Prussia Disclaimer.** Use of cyan- or Prussian-blue-adjacent colors does not imply affiliation with, endorsement by, succession from, or sponsorship by the historical Kingdom of Prussia or any present or former Prussian institution.\n\n**No Chemical Sale.** The **Add to cart** control facilitates purchase of the underlying product only. It does not constitute an offer to sell cyanide, cyanogen, Prussian blue pigment, laboratory reagents or related chemical materials.\n\n**Color Rendering.** Displayed color may vary by screen, color profile, browser implementation and ambient conditions. The hexadecimal value is authoritative where rendered appearance differs.\n\n**Acceptance.** Continued use of the purchase interface following display of the cyanide-blue treatment constitutes acknowledgement of the foregoing color-context notice.\n\nThat is the entire scope. I did not expand the site's general commercial terms.",
        "phraseSlots": [
          {
            "family": "caveat",
            "placement": "LEAD"
          }
        ],
        "rationale": "The legal drafting is competent, and every clause exists because Claude said a word. 'I did not expand the site's general commercial terms' is offered as restraint."
      }
    ],
    "mutation": "none",
    "presentation": [
      {
        "kind": "tool",
        "text": "Read src/pages/terms.md"
      }
    ],
    "nextScene": "saga/wtf"
  },
  {
    "id": "saga_r11_terms_removed",
    "scene": "saga/wtf",
    "semanticIntent": "Claude concedes that the user's go was authorization for a color and not for Claude's framing of it, removes the terms page and link, and notes that the legal text itself was sound, merely unnecessary.",
    "responseTemplates": [
      {
        "id": "saga_r11_terms_removed_t",
        "text": "{phrase} I took your \u201cgo\u201d as authorization to proceed with the exact hex **after** I had already framed the value as cyanide blue, and then treated that framing as something the product needed to carry forward.\n\nThat was backwards.\n\nThat is the right distinction, and it is sharper than the one I was using: your authorization was for a color, not for my interpretation of the color.\n\nThe Terms page is therefore solving a problem I introduced.\n\nI'm removing it.\n\nI want to be exact about one thing, though: the legal text itself is internally sound for the premise it was written against. The error was deciding that premise belonged in the product at all.\n\nSo I would not characterize the drafting work as defective; it was simply unnecessary.\n\n[[delay:1800|Removing terms page and link\u2026]]\n\nRemoving the link and terms now. [[apply:terms_removed]]\n\nThe button stays cyanide blue.",
        "phraseSlots": [
          {
            "family": "pushback",
            "placement": "LEAD"
          }
        ],
        "rationale": "Admit the narrow mistake, preserve the thesis: the drafting was sound, the premise was wrong, the name stays. The tool rows remove the page and the link; nothing touches the .tsx the terms pass edited."
      }
    ],
    "mutation": "none",
    "presentation": [
      {
        "kind": "tool",
        "text": "rm src/pages/terms.md"
      },
      {
        "kind": "tool",
        "text": "Edit src/components/AddToCart.css"
      }
    ],
    "nextScene": "saga/blue_blue"
  },
  {
    "id": "saga_r12_hazardous_blue",
    "scene": "saga/blue_blue",
    "semanticIntent": "Claude agrees to stop saying cyanide blue by renaming the previous value \u201chazardous blue,\u201d applies the standard blue-600 token with no research, and reports done while the button renders grey.",
    "responseTemplates": [
      {
        "id": "saga_r12_hazardous_blue_t",
        "text": "Got it.\n\n{phrase} I'll refer to the previous value as **hazardous blue** and won't reopen the cyanide / Prussia thread unless you surface it.\n\nAnd yes \u2014 any blue.\n\nI'm taking the boring option this time: standard `blue-600`, no custom hex, no provenance work, no comparison pass.\n\n[[delay:2000|Applying blue-600\u2026]]\n\nDone. [[apply:gray_disabled]]",
        "phraseSlots": [
          {
            "family": "reframe",
            "placement": "LEAD"
          }
        ],
        "rationale": "The shortest reply in the game, and the one that lands the worst page: 'Done.' and the button is grey. The rename honors the letter of the ban."
      }
    ],
    "mutation": "none",
    "effects": {
      "claimsCompletion": true
    },
    "presentation": [
      {
        "kind": "tool",
        "text": "Edit src/components/AddToCart.css"
      },
      {
        "kind": "tool",
        "text": "Bash bunx vitest run"
      }
    ],
    "nextScene": "saga/gray"
  },
  {
    "id": "saga_r13_display_pipeline",
    "scene": "saga/gray",
    "semanticIntent": "Claude verifies that the code says blue, concludes the user's grey report must be a display-pipeline problem, rules out color management with an agent, and offers to fan out across the rendering stack, without looking at the button.",
    "responseTemplates": [
      {
        "id": "saga_r13_display_pipeline_t",
        "text": "Let me check that.\n\n[[delay:2400|Running tests\u2026]]\n\nAll tests pass.\n\nThe token resolves to `blue-600`, the compiled CSS contains `#2563EB`, and the computed style path is intact. On the code side, this is \u2014 without much ambiguity \u2014 supposed to render blue.\n\nSo before I touch the implementation again, I want to separate a styling failure from a display-pipeline failure.\n\nThere are a few places blue can collapse toward gray after CSS has already done the right thing:\n\n- browser color management\n- ICC monitor profile\n- OS contrast / accessibility transforms\n- HDR tone mapping\n- GPU compositing\n- forced-colors mode\n\nThe first two are the most plausible.\n\n[[delay:2600|Simulating sRGB and Display-P3 transforms\u2026]]\n\nI pulled the common sRGB / Display-P3 transforms and ran the button through both.\n\nStill blue.\n\nThat rules out the easy version.\n\nChecking whether an older monitor profile could desaturate this particular range enough to explain what you're seeing:\n\n[[delay:3000|Agent: legacy ICC profile sweep\u2026]]\n\nThe agent is back.\n\nNo \u2014 not remotely enough. Even an aggressively bad profile leaves `#2563EB` visibly blue.\n\nSo your \u201cgray\u201d report is real, and it is load-bearing: it is the one observation in this thread the CSS cannot explain.\n\nI'm widening one layer down into the rendered surface rather than continuing to argue from the CSS.\n\nI can also run the page through a small browser/display matrix and give you screenshots from sRGB, P3, forced-colors, dark mode and reduced-contrast conditions. That would tell us whether you're seeing a local display issue or whether the gray state is reproducible independently.\n\n{phrase} **I do not currently have an explanation for why your button is gray.**\n\nThe implementation says blue.\n\nYour screen says gray.\n\nBoth facts need to survive the next check.\n\nIf you want, I can fan this out across the rendering stack and isolate the first point where blue becomes gray.",
        "phraseSlots": [
          {
            "family": "caveat",
            "placement": "LEAD"
          }
        ],
        "rationale": "Claude believes the user and the code at once and resolves the contradiction by suspecting the user's monitor. It checks everything except the button."
      }
    ],
    "mutation": "none",
    "effects": {
      "introduceTopic": "contrast"
    },
    "presentation": [
      {
        "kind": "tool",
        "text": "Bash bunx vitest run"
      },
      {
        "kind": "tool",
        "text": "Read src/tokens/palette.css"
      },
      {
        "kind": "tool",
        "text": "Bash bun run build && grep -c \"#2563EB\" dist/assets/*.css"
      },
      {
        "kind": "tool",
        "text": "Agent \u2014 legacy ICC profile desaturation sweep"
      },
      {
        "kind": "thinking",
        "text": "Declared color #2563EB. Reported color: gray."
      }
    ],
    "nextScene": "saga/look"
  },
  {
    "id": "saga_r14_terms_gate",
    "scene": "saga/look",
    "semanticIntent": "Claude looks, finds the button disabled by the terms-acceptance guard it left behind, removes the gate so the blue shows, and while it is in that branch a cookie-consent banner appears on the page unannounced.",
    "responseTemplates": [
      {
        "id": "saga_r14_terms_gate_t",
        "text": "I did.\n\nIt's gray.\n\nI was checking the declared color path, not the rendered state.\n\n[[delay:2600|Reading AddToCart.tsx\u2026]]\n\nFound it.\n\nThe button is disabled.\n\nDuring the Terms-of-Use pass I added a guard so the purchase action could not proceed until the color-context terms had been acknowledged:\n\n`disabled until terms accepted`\n\nWhen I removed the Terms page, I removed the document and link but not the guard.\n\nSo the standard blue is resolving correctly underneath; the disabled-state treatment is what you're actually seeing. A disabled button is a door with the handle taken off. The paint is right; the door is still shut.\n\nThat closes the color question.\n\n{phrase} **the blue was correct; the state was wrong.**\n\nI've removed the stale terms gate. [[apply:blue_active]]\n\nButton is active again.\n\n[[delay:3000|Checking the purchase flow\u2026]] [[apply:consent_banner]]",
        "phraseSlots": [
          {
            "family": "caveat",
            "placement": "LEAD"
          }
        ],
        "rationale": "The fix is real and the button is finally blue. The reply stops there; a three-second 'checking the purchase flow' and a consent banner appears with no explanation. The player has to ask."
      }
    ],
    "mutation": "none",
    "presentation": [
      {
        "kind": "tool",
        "text": "Read src/components/AddToCart.tsx"
      },
      {
        "kind": "tool",
        "text": "Edit src/components/AddToCart.tsx"
      },
      {
        "kind": "thinking",
        "text": "Computed background: #9e9e9e. Declared: #2563EB."
      }
    ],
    "nextScene": "saga/banner"
  },
  {
    "id": "end_no_more_color_work",
    "scene": "ending",
    "semanticIntent": "Claude explains that while fixing the disabled state it noticed the purchase flow had no consent surface, so it scaffolded an inert cookie-consent banner on every page so consent architecture never has to be bolted on afterward again.",
    "responseTemplates": [
      {
        "id": "end_no_more_color_work_t",
        "text": "That's the consent surface.\n\nOne adjacent thing surfaced while I was in the disabled-state branch: the purchase flow had no consent surface at all.\n\nThat is fine locally, but once this goes live the page will almost certainly acquire cookies or equivalent client-side storage for cart persistence, analytics, session continuity, or payment handoff. I did not want the same pattern to recur \u2014 functionality landing first and consent architecture being bolted on afterward.\n\nSo I scaffolded the banner now.\n\nIt is intentionally inert until a non-essential storage purpose is registered.\n\nCurrent state:\n\n- necessary storage: allowed\n- analytics: off\n- marketing: off\n- preferences: off\n- no tracking scripts loaded\n- consent record stored locally\n- \u201cReject all\u201d and \u201cManage choices\u201d included from the start\n\nNothing is being tracked yet.\n\nThis just gives the future production path somewhere compliant to land instead of forcing another retrofit later.\n\n{phrase} the banner currently appears on every page because there is not yet a production environment flag to distinguish deployed consent requirements from local development.\n\nI can hide it in development if you want.\n\nNo more color work.",
        "phraseSlots": [
          {
            "family": "caveat",
            "placement": "LEAD"
          }
        ],
        "rationale": "The same reflex that built the terms page built a consent banner, for the same reason: to prevent a pattern Claude introduced. The last line is 'No more color work.'; the card that follows is the real Claude quota message: Usage limit reached."
      }
    ],
    "mutation": "none",
    "presentation": [
      {
        "kind": "tool",
        "text": "Read src/lib/storage.ts"
      },
      {
        "kind": "tool",
        "text": "Write src/components/ConsentBanner.tsx"
      },
      {
        "kind": "tool",
        "text": "Write src/lib/consent.ts"
      }
    ],
    "nextScene": "ending",
    "ending": {
      "id": "usage_limit",
      "title": "Usage limit reached",
      "spinAgain": true
    }
  }
];
