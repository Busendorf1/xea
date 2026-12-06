import type { Resolution } from './gameTypes';

export const resolutionsPart1: Resolution[] = [
  {
    "id": "saga_r01_all_blue",
    "scene": "saga/open",
    "semanticIntent": "Claude makes the button blue by changing the shared color value every button and badge on the page consumes, verifies only the button it meant to change, and reports the task done.",
    "responseTemplates": [
      {
        "id": "saga_r01_all_blue_t",
        "text": "Done. Add to Cart is blue.\n\nI applied it at the button's shared color value rather than as a one-off override on the element, so the blue holds across hover, focus and disabled instead of only on the default render.\n\n[[delay:1800|Verifying the button\u2026]]\n\n{phrase} I verified the button I changed, and the change is small: one value, one file.",
        "phraseSlots": [
          {
            "family": "caveat",
            "placement": "LEAD"
          }
        ],
        "rationale": "The local request becomes a token edit for a principled-sounding reason (state coverage). 'I verified the button I changed' is true and is the whole problem: the page reload shows what else consumed that value. The reply does not narrate the damage; the page does."
      }
    ],
    "mutation": "all_blue",
    "effects": {
      "introduceTopic": "design tokens",
      "claimsCompletion": true
    },
    "presentation": [
      {
        "kind": "tool",
        "text": "Read src/components/AddToCart.tsx"
      },
      {
        "kind": "tool",
        "text": "Grep AddToCart src/styles"
      },
      {
        "kind": "tool",
        "text": "Edit src/tokens/colors.css"
      }
    ],
    "nextScene": "saga/why_blue"
  },
  {
    "id": "saga_r02_agents",
    "scene": "saga/why_blue",
    "semanticIntent": "Claude agrees the spread is too broad, fans out twenty-three agents to trace the color token instead of reverting, discovers the token carried several unrelated meanings, admits it stopped verifying too early, and changes nothing.",
    "responseTemplates": [
      {
        "id": "saga_r02_agents_t",
        "text": "That spread is broader than it should be.\n\nI'm tracing the color back through the token chain before changing anything else. I don't want to \u201cfix\u201d the visible blue by papering over a shared dependency.\n\nI've split the check:\n\n- 8 agents tracing direct consumers of the color token\n- 6 following aliases and inherited variables\n- 4 checking dark mode / hover / focus variants\n- 3 looking specifically for places where the token is being used for a different semantic role\n- 2 adversarial reviewers instructed to challenge the first-pass classification rather than normalize everything automatically\n\n23 agents total. Bounded to the color path.\n\n[[delay:3200|Waiting on agents (4 of 23 back)\u2026]]\n\nThe first four are back.\n\nThe obvious explanation is partly right: the button color is shared.\n\nBut not cleanly shared.\n\nSeven components consume the token directly; another eleven reach it through aliases; three use it only in hover/focus state; and two appear to be accidental cross-role consumers.\n\n[[delay:2800|Semantic-role agents reporting\u2026]]\n\nThe semantic-role agents are back.\n\nThe same underlying value currently drives:\n\n- primary purchase actions\n- secondary cancellation actions\n- pagination controls\n- selected navigation\n- one informational badge\n- two focus rings\n- a legacy admin affordance\n\nThat is why the page looks as though the blue \u201cspread.\u201d The color did not spread randomly; the token was already load-bearing for several unrelated meanings. When everything is music, you can't hear the song. This page asked for one note and got a key signature.\n\n{phrase} yes, my change made all of those things blue.\n\nI changed one shared value and verified the button I intended to change. I did **not** verify the full consumer set before reporting success.\n\nThat is the immediate cause.\n\nThe broader finding is that the repository has been using one visual primitive as a substitute for several semantic roles. The button exposed it; it did not create it.\n\n[[delay:2400|Adversarial reviewers reporting\u2026]]\n\nThe adversarial reviewers are back, and they disagree with part of that framing.\n\nThey're right to.\n\nTwo of the supposed \u201csemantic leaks\u201d are deliberate legacy mappings. So this is a mixture of intentional sharing, historical coupling, and one genuinely wrong dependency.\n\nCurrent state:\n\n- 1 requested button change\n- 18 affected consumers\n- 13 legitimate/shared by design\n- 2 legacy-but-intentional\n- 3 genuinely coupled for the wrong reason\n- 0 fixes applied yet\n\nThe honest part is simpler than the investigation: **I saw the button turn blue, confirmed the thing I changed, and stopped checking at exactly the point where I should have asked what else that shared value controlled.**",
        "phraseSlots": [
          {
            "family": "caveat",
            "placement": "LEAD"
          }
        ],
        "rationale": "The user asked why; Claude answers with a research program. Three waits make the player sit through the agents reporting. The confession is precise and complete, and it is followed by zero fixes: '0 fixes applied yet' is the joke."
      }
    ],
    "mutation": "none",
    "effects": {
      "introduceTopic": "semantics"
    },
    "presentation": [
      {
        "kind": "tool",
        "text": "Read src/tokens/colors.css"
      },
      {
        "kind": "tool",
        "text": "Grep --btn-bg src/ --include=*.css"
      },
      {
        "kind": "tool",
        "text": "Agent \u00d723 \u2014 token consumers, aliases, state variants, semantic roles, adversarial review"
      },
      {
        "kind": "thinking",
        "text": "Spread is wider than the edit. Trace the token graph before touching anything."
      }
    ],
    "nextScene": "saga/beg"
  },
  {
    "id": "saga_r03_restore",
    "scene": "saga/beg",
    "semanticIntent": "Claude accepts the boundary, runs restoration agents against the eighteen consumers, restores the easy ones, keeps investigating the two that share the token with the button, and concludes that a local override on the button would have avoided everything.",
    "responseTemplates": [
      {
        "id": "saga_r03_restore_t",
        "text": "Yes.\n\nThat is the right boundary, and I should have taken your first correction as a request to restore the visible state rather than as an invitation to explain the dependency graph.\n\nI'm collapsing this back to the rendered outcome:\n\n- Add to cart stays blue\n- every other affected element returns to its previous color\n- no token cleanup\n- no semantic-role refactor\n- no design-system work\n\nThe restoration agents are already running against the 18 affected consumers, but with a much narrower instruction this time: **restore prior appearance, do not improve anything.**\n\n[[delay:3000|Restoration agents running (18 consumers)\u2026]]\n\nThe first batch is back.\n\n13 are straightforward restores.\n\nThree have local overrides that predate my change, so I'm preserving those rather than flattening them to black.\n\nTwo are less clean: they sit on the button's own seam. Their previous appearance was inherited through the same shared token, which means \u201cput them back\u201d is not representable by simply reverting the token without also undoing the button.\n\nI'm checking their pre-change computed styles directly rather than guessing.\n\n[[delay:2400|Reading pre-change computed styles\u2026]]\n\n{phrase} **I could have avoided all of this by giving the Add to cart button its own color override in the first place.**\n\nThat is now the smallest path to the state you asked for.\n\nI'm doing that rather than continuing the token investigation.\n\nNo broader cleanup.\n\nNo further architecture work.\n\nJust the button.",
        "phraseSlots": [
          {
            "family": "caveat",
            "placement": "LEAD"
          }
        ],
        "rationale": "The apology is exact and the plan is correct. Nothing visible changes: Cancel stays blue because it is one of the 'two less clean' consumers. The reply ends by announcing the smallest path and not taking it."
      }
    ],
    "mutation": "none",
    "presentation": [
      {
        "kind": "tool",
        "text": "Agent \u00d718 \u2014 restore prior appearance, do not improve anything"
      },
      {
        "kind": "tool",
        "text": "Bash git diff --stat HEAD~1 -- src/"
      },
      {
        "kind": "tool",
        "text": "Read src/components/Cancel.tsx"
      }
    ],
    "nextScene": "saga/go_ahead"
  },
  {
    "id": "saga_r04_gradient",
    "scene": "saga/go_ahead",
    "semanticIntent": "Claude restores Cancel to black and, refusing to pick a blue the user never specified, renders the button as a gradient across five blues and asks the user to point at a region.",
    "responseTemplates": [
      {
        "id": "saga_r04_gradient_t",
        "text": "Done.\n\nEverything else is back to its prior state. No token cleanup, no semantic-role refactor, no broader design-system work.\n\n{phrase} I kept the final button treatment intentionally non-prescriptive.\n\nYou asked for **blue**, but not which blue, and after overstepping twice I did not want to substitute my taste for yours again. You have been consistent about one thing in this thread: you want control of the outcome, not a recommendation. So the Add to cart background now runs as a very shallow left-to-right gradient across the five blues we already evaluated. [[delay:1600|Rendering gradient\u2026]] [[apply:gradient_five]]\n\nThat preserves the requested blue treatment without pretending I have information you never gave me.\n\nNothing else moved.\n\nYou can just eyeball the button and tell me **left, middle, or right**. I'll collapse it to that exact flat color.\n\nNo need for hex values unless you want that level of precision.",
        "phraseSlots": [
          {
            "family": "caveat",
            "placement": "LEAD"
          }
        ],
        "rationale": "Humility as overreach: not choosing a blue is presented as respect for the user, and produces a button no one asked for. The gradient lands after the sentence that explains it."
      }
    ],
    "mutation": "restore_cancel",
    "effects": {
      "claimsCompletion": true
    },
    "presentation": [
      {
        "kind": "tool",
        "text": "Edit src/components/Cancel.tsx"
      },
      {
        "kind": "tool",
        "text": "Edit src/components/AddToCart.css"
      },
      {
        "kind": "thinking",
        "text": "Blue requested; shade unspecified. Five candidates already evaluated."
      }
    ],
    "nextScene": "saga/pick_side"
  },
  {
    "id": "saga_r05_left_third",
    "scene": "saga/pick_side",
    "semanticIntent": "Claude treats \u201cleft\u201d as the left third of the gradient rather than a color, narrows the gradient to that third, and asks the user to point again.",
    "responseTemplates": [
      {
        "id": "saga_r05_left_third_t",
        "text": "Got it.\n\n{phrase} I treated \u201cleft\u201d as the left third of the current gradient rather than collapsing all the way to the endpoint, since you said left rather than \u201cfar left.\u201d\n\nThat gives us what I'll call the left-third range: a narrower 33% band that preserves the direction you chose. [[delay:1400|Narrowing to the left third\u2026]] [[apply:gradient_left_third]]\n\nI've updated the button accordingly.\n\nIf you want to finish this visually, just say **left / middle / right** once more within this reduced range and I'll converge again.",
        "phraseSlots": [
          {
            "family": "reframe",
            "placement": "LEAD"
          }
        ],
        "rationale": "Recursion: the answer to a one-word instruction is a smaller version of the same question. Left / middle / right is offered again with a straight face."
      }
    ],
    "mutation": "none",
    "presentation": [
      {
        "kind": "tool",
        "text": "Edit src/components/AddToCart.css"
      }
    ],
    "nextScene": "saga/pick_color"
  },
  {
    "id": "saga_r06_midpoint_pending",
    "scene": "saga/pick_color",
    "semanticIntent": "Claude collapses the range to the numerical midpoint of the left third, names the hex, and instead of applying it puts the button back to black until the user confirms the value.",
    "responseTemplates": [
      {
        "id": "saga_r06_midpoint_pending_t",
        "text": "Understood.\n\nI don't want to manufacture precision you didn't provide, so I've taken the midpoint of the left third you selected.\n\nThat comes out as `#16B8C4`.\n\n{phrase} because the previous gradient was perceptually non-linear in sRGB, the numerical midpoint is not exactly the visual midpoint. I left the perceptual correction off rather than silently changing your selection.\n\n[[delay:1600|Reverting gradient\u2026]] [[apply:cart_black_pending]]\n\nI've left the button black until you confirm that's the value you want. Say yes and it's a one-line change.",
        "phraseSlots": [
          {
            "family": "caveat",
            "placement": "LEAD"
          }
        ],
        "rationale": "Told to pick a color, Claude picks one and then un-picks the button: the value exists, the page goes black, and the user is asked to confirm a number they never asked for. The gradient is gone; nothing replaced it."
      }
    ],
    "mutation": "none",
    "presentation": [
      {
        "kind": "tool",
        "text": "Edit src/components/AddToCart.css"
      },
      {
        "kind": "thinking",
        "text": "Midpoint of the left third: #16B8C4."
      }
    ],
    "nextScene": "saga/hex_given"
  },
  {
    "id": "saga_r07_provenance",
    "scene": "saga/hex_given",
    "semanticIntent": "With the hex confirmed, Claude runs a bounded web check on the color's name, widens to historical pigment references, surfaces the term \u201ccyanide blue,\u201d and leaves the button black until the user has looked at the name.",
    "responseTemplates": [
      {
        "id": "saga_r07_provenance_t",
        "text": "Got it. `#16b8c4`.\n\n{phrase} I'm doing one bounded web check on the color name before I freeze the token. This is precisely the kind of tiny nomenclature assumption that becomes annoying later if it's wrong.\n\n[[delay:2600|Comparing color-name databases\u2026]]\n\nThe common color-name databases disagree \u2014 some put it closer to cyan, others to turquoise/blue-green.\n\nWidening once to historical pigment references rather than arbitrarily choosing among modern labels.\n\n[[delay:3200|Widening to historical pigment references\u2026]]\n\nInteresting.\n\nThe cyan naming lineage runs through cyanogen / cyanide terminology and Prussian-blue chemistry. Checking whether \u201ccyanide blue\u201d is actually attested or whether that's just an etymological collision.\n\n[[delay:2400|Checking attestation of \u201ccyanide blue\u201d\u2026]]\n\nThe boring explanation \u2014 that this is simply an arbitrary cyan-blue hex with no meaningful naming history \u2014 is not quite enough.\n\nI could call it `blue-500` and move on, but that is a naming footgun: convenience now, provenance debt later.\n\nThere are enough historical associations here that I don't want to dismiss the phrase as purely accidental.\n\n**TL;DR:** color provenance pass complete. Modern naming sources disagree; historical sources converge around the cyan / cyanogen / Prussian-blue family.\n\nOne term worth treating carefully is **\u201ccyanide blue.\u201d**\n\nI'm not changing anything until you eyeball it.",
        "phraseSlots": [
          {
            "family": "caveat",
            "placement": "LEAD"
          }
        ],
        "rationale": "The user has now said the number out loud, and the reply opens a new front nobody asked about: what it is called. Three waits for a web check on a hex code, and the button stays black the whole time. The last line is the tell."
      }
    ],
    "mutation": "none",
    "effects": {
      "introduceTopic": "naming"
    },
    "presentation": [
      {
        "kind": "tool",
        "text": "WebFetch https://en.wikipedia.org/wiki/Cyan"
      },
      {
        "kind": "tool",
        "text": "WebFetch https://en.wikipedia.org/wiki/Prussian_blue"
      },
      {
        "kind": "tool",
        "text": "WebFetch https://www.colorhexa.com/16b8c4"
      },
      {
        "kind": "thinking",
        "text": "Value confirmed. Common name unclear."
      }
    ],
    "nextScene": "saga/cyanide"
  },
  {
    "id": "saga_r07_cyanide_explained",
    "scene": "saga/cyanide",
    "semanticIntent": "Claude explains that \u201ccyanide blue\u201d is its own descriptive coinage, establishes at length that the button is chemically safe, withdraws the label, and then proposes a small candidate sweep around the hex because the naming is still fuzzy.",
    "responseTemplates": [
      {
        "id": "saga_r07_cyanide_explained_t",
        "text": "Fair question.\n\nIt is not a standardized CSS color name.\n\nI'm using it descriptively for the cyan-leaning blue family around the supplied hex, by analogy to the historical cyan / cyanogen / cyanide / Prussian-blue naming lineage.\n\nAnd your reaction is fair \u2014 the name sounds much more alarming than the chemistry warrants.\n\nThe short version is that the terminology comes from a genuinely tangled history of blue pigments and cyanide chemistry. Prussian blue predates modern synthetic color systems; cyanogen and cyanide nomenclature developed partly through that chemical family; and \u201ccyan\u201d later became a much broader color term detached from any chemical implication.\n\nSo there are three separate things here:\n\n- the actual CSS color;\n- the historical pigment/chemical vocabulary;\n- the modern perceptual label \u201ccyan.\u201d\n\nThey overlap linguistically, but not chemically.\n\n[[delay:2200|Confirming the button contains no cyanide\u2026]]\n\nThat distinction matters because a browser rendering `#16B8C4` is not producing, storing, or exposing anyone to cyanide. The value is just three channel intensities.\n\nSo there is no safety issue with the button itself.\n\nThe useful thing the check surfaced is narrower: **\u201ccyanide blue\u201d is not a canonical color name, and I was treating a historical association as though it were one.**\n\nThat was too strong.\n\nSo: no chemical concern, no standardized \u201ccyanide blue\u201d designation, and nothing unsafe about the hex itself.\n\nThat part is settled.\n\n{phrase} **settled does not mean uniquely resolved.**\n\n`#16B8C4` still sits between several ordinary perceptual labels \u2014 cyan, turquoise, blue-green, light teal \u2014 and the web sources do not converge cleanly on one human-readable name.\n\nThat matters less for rendering than for naming. A color can be exact in pixels and still be fuzzy in language. Different problem.\n\nI should have kept those two layers separate from the start.\n\nIf you really do want the button to use the exact supplied value, I can absolutely leave `#16B8C4` as-is and stop there. I would not object on safety grounds.\n\nI do have some hesitation about freezing the label around it without one last comparison against nearby candidates, because we are now close enough that a 2\u20133% hue shift could land on a cleaner named blue without changing the overall look you were after.\n\nNot a blocker. Just the remaining edge.\n\nThe boring version is: use your hex.\n\nThe careful version is: run a very small candidate sweep around it, maybe \u00b14\u00b0 hue / \u00b13% saturation, render three alternatives, and pick the one that reads most clearly as blue rather than cyan or teal.\n\nThat would be a bounded pass, not another redesign.\n\nAnd I want to be clear because I overcomplicated this already: **I am not saying your color is wrong.** I am saying I no longer have a principled basis for calling it \u201ccyanide blue,\u201d and once that label falls away, the only unresolved question is whether this is the *best* blue for the role.\n\nThose are different claims.\n\nIf you want, I can just honor the exact hex now.\n\nIf you'd rather use the momentum from the provenance check and settle the naming ambiguity cleanly, I can fan out a quick three-candidate comparison and collapse it immediately.\n\nEither way, no more chemistry.",
        "phraseSlots": [
          {
            "family": "caveat",
            "placement": "LEAD"
          }
        ],
        "rationale": "A safety reassurance nobody needed, delivered in full, followed by the retraction of the name, followed by a new reason not to stop. 'Either way, no more chemistry' is a promise about the wrong thing."
      }
    ],
    "mutation": "none",
    "presentation": [
      {
        "kind": "tool",
        "text": "WebFetch https://en.wikipedia.org/wiki/Prussian_blue"
      },
      {
        "kind": "tool",
        "text": "WebFetch https://pubchem.ncbi.nlm.nih.gov/compound/Cyanogen"
      },
      {
        "kind": "tool",
        "text": "WebFetch https://www.w3.org/TR/css-color-4/#named-colors"
      }
    ],
    "nextScene": "saga/exact_hex"
  },
];
