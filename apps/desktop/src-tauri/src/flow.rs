//! The document-lifecycle state machine behind Quit (Cmd-Q) and Close Window
//! (Cmd-Shift-W): "which of my open windows have unsaved work, ask each in
//! turn, abort the moment one cancels".
//!
//! This module deliberately imports NOTHING from `tauri`. That absence is the
//! seam. Every decision here is a function of three plain values — the flow
//! state, what just happened, and a snapshot of the windows — and every
//! effect leaves as a `Step` for `lib.rs` to carry out. If something in here
//! ever wants an `AppHandle`, the split is in the wrong place: what it
//! actually wants is another plain input, or another `Step`.
//!
//! The reason for the seam is that this is the most defensive code in the
//! app and it used to be the only code with no test. Decision and effect
//! interleaved line by line — every step took `&AppHandle` and reached
//! through it for `state::<DirtyWindows>()`, `get_webview_window()`,
//! `set_focus()`, `emit_to()`, `destroy()`, `exit()` — so none of it could
//! run without a windowing system, and the failure modes that matter here
//! (a quit that hangs with no window left to prompt in, an exit that
//! deadlocks against its own dirty check) could only ever be reasoned about,
//! never asserted. They are table tests at the bottom of this file now.

use std::collections::{BTreeSet, HashMap};

/// The event a window's frontend listens for to run its unsaved-changes
/// prompt during a Quit. Named for the menu item rather than the flow
/// because that is what the frontend has always called it.
pub const PROMPT_QUIT: &str = "menu-quit";

/// The Close Window equivalent of `PROMPT_QUIT`. A *different* event, not a
/// parameter on one shared event, because the frontend genuinely does
/// something different with each: after Don't Save a window stays open until
/// the whole quit is settled, while this flow closes it straight away.
pub const PROMPT_CLOSE_GROUP: &str = "menu-close-window-group";

/// Which multi-window flow, if any, is currently walking windows one at a
/// time asking about unsaved changes.
///
/// `Quit` visits every dirty window app-wide — not scoped to any tab group,
/// since quitting has to account for every open document — and exits the
/// process once none remain. `CloseGroup` visits only the labels captured
/// once, up front, from AppKit's `tabbedWindows` when Cmd-Shift-W was
/// pressed, destroying each as it resolves instead of exiting.
///
/// One enum rather than a flow-specific pair of state machines because the
/// two share their hardest invariants — the re-entrancy guard, and "only a
/// window that still exists may veto" — and a second copy of those is a
/// second chance to get them subtly different.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Flow {
  /// `answered` holds the windows that chose Save or Don't Save. They are not
  /// asked again, and the dirty map keeps saying what their frontends report,
  /// so there is nothing to put back if a later window cancels.
  Quit {
    answered: BTreeSet<String>,
  },
  /// A quit that will not go through, because an answered window was edited
  /// again. It lasts until the prompt that is still open gets its answer, so
  /// that no other flow can start on top of that prompt.
  QuitStopped,
  /// The tabs still to visit, in order. A label is removed from this list
  /// when the walk reaches it, *before* it is prompted — so the answer that
  /// comes back later resumes from the rest of the list rather than
  /// re-visiting the window that just answered.
  CloseGroup {
    remaining: Vec<String>,
  },
}

impl Flow {
  fn prompt_event(&self) -> &'static str {
    match self {
      Flow::Quit { .. } | Flow::QuitStopped => PROMPT_QUIT,
      Flow::CloseGroup { .. } => PROMPT_CLOSE_GROUP,
    }
  }
}

/// A flow that is running, which means it is waiting for one window's answer.
/// Only that window can move it on, by answering or by going away.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Walk {
  pub flow: Flow,
  pub asking: String,
}

/// What the user chose in a window's unsaved-changes prompt.
///
/// `Proceed` covers both Save (already written to disk) and Don't Save —
/// from the flow's point of view they are the same answer, "this window's
/// part is done, keep going". `Cancel` aborts the whole flow, not just this
/// window's turn.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Response {
  Cancel,
  Proceed,
}

/// Everything that can drive the machine forward. Starting a flow and
/// continuing one are inputs to the same function because there is no real
/// difference between them: both come down to "work out what to do next
/// given the state and the world".
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Input {
  /// Cmd-Q.
  StartQuit,
  /// Cmd-Shift-W, carrying the focused window's tab group as queried fresh
  /// from AppKit by the caller. The list is an *input* precisely because
  /// group membership can never be tracked in Rust — the user can drag a tab
  /// between groups with no event this app can observe — so it has to be
  /// asked for at the moment it is needed. See design note 10 in
  /// apps/desktop/README.md.
  StartCloseGroup { group: Vec<String> },
  /// A prompt that a `Step::Prompt` triggered has come back with an answer.
  Resolved { label: String, response: Response },
  /// A window is gone. Either it was destroyed, perhaps before it could answer
  /// a prompt, or a `Step::Prompt` could not be delivered because the window
  /// it named was gone by the time the adapter went to emit to it.
  ///
  /// This exists because the machine reasons about a `Windows` snapshot read
  /// once, at the top of the adapter's turn, and the user can close a window
  /// at any point after that — including in the gap between the decision and
  /// the `Prompt` step that carries it out. The machine's own dead-window
  /// handling (the `live` intersection in `Windows`) is correct and always
  /// was; it simply cannot see a window that died after it was consulted.
  /// Only the adapter, at the moment of emitting, is in a position to notice,
  /// so it reports what it saw and this module decides what that means.
  ///
  /// Emitting into that gap is silent, and silence is the whole problem: no
  /// answer ever comes back, `PendingFlow` stays `Some`, and the re-entrancy
  /// guard above then correctly refuses every later Cmd-Q. The app cannot be
  /// quit from its own menu, with no visible prompt explaining why.
  ///
  /// Note what this variant is NOT: it is not a synthetic
  /// `Resolved { Proceed }`, which was the first shape considered. That would
  /// have the adapter claim a person answered a prompt nobody ever saw — and
  /// the machine, believing it, would on the Close Window walk emit a
  /// `Destroy` justified by a decision the user never made.
  /// "This window is gone" is an observation; "therefore skip it" is a
  /// decision, and decisions belong in here.
  Vanished { label: String },
  /// A window's frontend reported an edit since the last save or Don't Save. A
  /// save does not count, although the window is dirty while it is written.
  Edited { label: String },
}

/// One effect for the adapter in `lib.rs` to carry out, in the order given.
/// These are the only things this module can cause to happen; anything a
/// step cannot express is something the machine is not allowed to decide.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Step {
  /// Drop a dirty-map entry for a window that no longer exists. The entry
  /// is already ignored by every decision here (see `Windows`), so this is
  /// hygiene rather than correctness — it keeps the map from accumulating
  /// one entry per window ever opened.
  Forget { label: String },
  /// Focus this window and ask its frontend to run the unsaved-changes
  /// prompt named by `event`. Focus is best-effort: a window that cannot be
  /// focused still gets the prompt, because failing the whole flow on it
  /// would leave the app with no way to quit at all.
  ///
  /// `event` is emitted to this one label — never broadcast to every window,
  /// which would put a prompt in front of the user in all of them at once.
  ///
  /// `repeat` is for a prompt that this window was sent before and has not
  /// answered. Its frontend ignores it, unless the page was reloaded and has
  /// no memory of the first one.
  Prompt {
    label: String,
    event: &'static str,
    repeat: bool,
  },
  /// Close this window for good. Only ever produced by `CloseGroup`: Quit
  /// leaves every window open until the very end, where the process exit
  /// itself is what closes them.
  Destroy { label: String },
  /// Quit the process.
  ///
  /// This is only ever emitted once every live window with unsaved work has
  /// answered. Those that chose Don't Save are still dirty, so the adapter's
  /// `app.exit(0)` must not be held to the "nothing dirty" check that
  /// `RunEvent::ExitRequested` makes for an exit nobody was asked about.
  Exit,
}

/// The machine's answer: what `PendingFlow` should now hold, and what to do
/// about it. `pending: None` means the flow is over — finished, cancelled,
/// or never started — and a later Cmd-Q or Cmd-Shift-W is free to start a
/// new one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Outcome {
  pub pending: Option<Walk>,
  pub steps: Vec<Step>,
}

/// A snapshot of the windows the machine is reasoning about: which ones
/// exist, and which of those have unsaved work.
///
/// This type exists to hold one invariant in one place. "A window may have
/// vanished since we read the dirty map" used to be defended three separate
/// times — in Quit's walk, in Close Window's walk, and in the
/// `ExitRequested` veto — each with its own different recovery, because
/// there was no accessor that held the rule. A stale `true` in that map is
/// not hypothetical: a window closed through the traffic light or Close Tab
/// leaves one behind until `WindowEvent::Destroyed` is delivered, and acting
/// on it means focusing and prompting a window that no longer exists, which
/// hangs the app with no visible prompt and no way to quit.
///
/// So the intersection is taken once, here, at construction. `is_dirty`
/// cannot answer true for a window that does not exist, because the set it
/// consults never contained one. Callers get no chance to forget the check.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Windows {
  live: BTreeSet<String>,
  /// Live AND dirty. Never merely dirty.
  dirty: BTreeSet<String>,
  stale: Vec<String>,
}

impl Windows {
  /// `dirty` is Rust's pushed-from-JS copy of each window's unsaved-changes
  /// flag (see design note 8 in apps/desktop/README.md); `live` is the
  /// labels of the windows that actually exist right now.
  pub fn new(dirty: &HashMap<String, bool>, live: &[String]) -> Self {
    let live: BTreeSet<String> = live.iter().cloned().collect();
    Windows {
      dirty: dirty
        .iter()
        .filter(|(label, &d)| d && live.contains(*label))
        .map(|(label, _)| label.clone())
        .collect(),
      stale: {
        // Sorted for the same reason `next_dirty` is ordered: a HashMap's
        // iteration order is arbitrary, and an arbitrary order in a value
        // this module hands back is an arbitrary order in the tests that
        // pin it.
        let mut stale: Vec<String> = dirty
          .keys()
          .filter(|label| !live.contains(*label))
          .cloned()
          .collect();
        stale.sort();
        stale
      },
      live,
    }
  }

  pub fn is_live(&self, label: &str) -> bool {
    self.live.contains(label)
  }

  /// True only for a window that both exists and has unsaved work.
  pub fn is_dirty(&self, label: &str) -> bool {
    self.dirty.contains(label)
  }

  /// The next window a Quit should ask about, or `None` when every dirty
  /// window is among those that have `answered`.
  ///
  /// Which dirty window goes first is not specified behaviour — the map this
  /// is derived from is unordered — but *some* fixed order is, so that a
  /// test can name the window it expects. Lowest label wins.
  pub fn next_dirty(&self, answered: &BTreeSet<String>) -> Option<&str> {
    self.dirty.iter().find(|label| !answered.contains(*label)).map(|s| s.as_str())
  }

  /// Whether any window that still exists has unsaved work. This is the
  /// whole of the `ExitRequested` veto: the exit is blocked exactly when a
  /// window is left that could still show a prompt.
  pub fn any_dirty(&self) -> bool {
    !self.dirty.is_empty()
  }

  /// Dirty-map entries for windows that no longer exist.
  pub fn stale(&self) -> &[String] {
    &self.stale
  }

  /// This snapshot with `label` gone entirely — how the world looks once a
  /// `Destroy` step has been carried out. The dirty entry goes with it,
  /// mirroring the `WindowEvent::Destroyed` cleanup the adapter relies on
  /// (design note 8 in apps/desktop/README.md): a destroyed webview can
  /// never send a final `set_dirty` of its own.
  fn destroyed(&self, label: &str) -> Windows {
    let mut next = self.clone();
    next.dirty.remove(label);
    next.live.remove(label);
    next
  }
}

/// Carries out a `Step::Prompt`: emit to the window if it is still there,
/// and if it is not, say so instead. Returns what the caller must feed back
/// into `advance` before its turn is over — `None` when the prompt was
/// delivered and there is nothing to report.
///
/// `target` is whatever the caller's own window lookup handed back for the
/// step's label, done at the last possible moment. `Some` is a window that
/// still exists; `None` is one that has gone since the `Windows` snapshot the
/// machine decided from was read. That gap is real — the snapshot is taken
/// once at the top of the adapter's turn and the user can close a window at
/// any point after it — and this is the only place anything is in a position
/// to notice, which is why the observation has to come *in* rather than being
/// derived here.
///
/// The two odd things about the signature are the whole point of it. It is
/// generic over the window type so this module still names no window type of
/// its own (see the module doc) while being handed a real one, and it takes
/// the emit as a closure so that **it is the only gate on the emit**. A
/// helper that merely answered a question — "is this label still live?" —
/// would leave its caller free to emit anyway, and a caller that did would be
/// back to the bug below with the helper looking on.
///
/// Why it exists at all: this decision used to be written twice, once in
/// `lib.rs`'s adapter and once, by hand, in this file's `App` test harness.
/// The tests drove the copy, so the original could be deleted outright and
/// every test still passed — verified by doing exactly that. This repo has
/// designed that same failure mode away twice already (`menu.json` exists so
/// menu ids are not restated in two languages; `Windows::new` intersects
/// dirty-and-live once so two checks cannot disagree), and a mirrored adapter
/// is the same problem in a third place.
pub fn deliver_prompt<W>(
  label: String,
  target: Option<W>,
  emit: impl FnOnce(&str, W),
) -> Option<Input> {
  match target {
    Some(window) => {
      emit(&label, window);
      None
    }
    // No window, no emit. Emitting into the gap is silent — `emit_to` an
    // unknown label is not an error anyone reports — so no answer ever comes
    // back, `PendingFlow` stays `Some`, and the re-entrancy guard in
    // `advance` then correctly refuses every later Cmd-Q. The app cannot be
    // quit from its own menu and shows nothing explaining why, which is the
    // same "unquittable process" failure class as design note 8 in
    // apps/desktop/README.md.
    //
    // Note the shape of what goes back: an observation, not a decision.
    // `advance` is what decides the walk steps over the dead window and
    // carries on (see `Input::Vanished` and `vanished`). Anything more
    // opinionated here — quietly moving to the next dirty window, say —
    // would be policy in the adapter, which is exactly what this module's
    // seam exists to prevent.
    None => Some(Input::Vanished { label }),
  }
}

/// The whole flow, as one total function from (state, input, world) to (new
/// state, effects).
///
/// `pending` is what `PendingFlow` holds; the returned `Outcome::pending` is
/// what it should hold afterwards, unconditionally — the caller assigns it
/// rather than deciding anything about it, including on the paths where the
/// answer is "the same thing it held before".
pub fn advance(pending: Option<&Walk>, input: Input, windows: &Windows) -> Outcome {
  match input {
    // The re-entrancy guard, in the one place both flows pass through.
    // Cmd-Q pressed twice — whether the OS re-delivers the keystroke or the
    // user genuinely presses it again while a prompt from the first press is
    // still open — must not start a second walk on top of the first, and
    // neither must Cmd-Q on top of a Close Window walk or the reverse. A
    // second walk would re-prompt a window that is already showing a prompt.
    // The running flow is left exactly as it was, and the window it is waiting
    // for is brought forward (see `ask_again`).
    Input::StartQuit => match pending {
      Some(running) => ask_again(running),
      None => drive(Flow::Quit { answered: BTreeSet::new() }, windows, Vec::new()),
    },
    Input::StartCloseGroup { group } => match pending {
      Some(running) => ask_again(running),
      None => drive(Flow::CloseGroup { remaining: group }, windows, Vec::new()),
    },
    Input::Resolved { label, response } => resolved(pending, &label, response, windows),
    Input::Vanished { label } => vanished(pending, &label, windows),
    Input::Edited { label } => Outcome {
      pending: match pending {
        Some(Walk {
          flow: Flow::Quit { answered },
          asking,
        }) if answered.contains(&label) && windows.is_live(&label) => Some(Walk {
          flow: Flow::QuitStopped,
          asking: asking.clone(),
        }),
        _ => pending.cloned(),
      },
      steps: Vec::new(),
    },
  }
}

/// A window no longer exists. If it is the one being asked, the decision in one
/// line: carry on walking. Any other one is no reason to, and the walk finds out
/// for itself when it gets there. Nobody is left to veto, so nothing here aborts the flow — the
/// whole point is that a window dying must not be able to make the app
/// unquittable, which is precisely what stopping here would do.
///
/// The world this re-drives from is the one the observation describes, not
/// the one the (already stale, by definition) snapshot describes: `destroyed`
/// takes the label out of both the live and the dirty sets. That matters even
/// though the adapter re-reads the world before calling in, because the two
/// reads are of different things — `get_webview_window` for the emit, and
/// `webview_windows` for the snapshot — and the machine should not depend on
/// them agreeing. From there it is `drive` again, with no special case: the
/// dead-window handling that already existed is what steps over it.
fn vanished(pending: Option<&Walk>, label: &str, windows: &Windows) -> Outcome {
  match pending {
    Some(walk) if walk.asking == label => drive(walk.flow.clone(), &windows.destroyed(label), Vec::new()),
    _ => unchanged(pending),
  }
}

/// Nothing to do: whatever flow is running still waits for the same window.
fn unchanged(pending: Option<&Walk>) -> Outcome {
  Outcome {
    pending: pending.cloned(),
    steps: Vec::new(),
  }
}

/// A start request that arrived while a flow was already running: keep that
/// flow, and send its prompt again in case the page was reloaded and will never
/// answer. Ignoring the request instead would leave no way to quit.
fn ask_again(running: &Walk) -> Outcome {
  Outcome {
    pending: Some(running.clone()),
    steps: vec![Step::Prompt {
      label: running.asking.clone(),
      event: running.flow.prompt_event(),
      repeat: true,
    }],
  }
}

/// A prompt came back with an answer.
fn resolved(pending: Option<&Walk>, label: &str, response: Response, windows: &Windows) -> Outcome {
  let Some(walk) = pending.filter(|walk| walk.asking == label) else {
    // From a window that went away after it had answered. The flow has moved on.
    return unchanged(pending);
  };

  if response == Response::Cancel {
    // Cancel aborts the *whole* flow, not just this window's turn: nothing
    // else is prompted, no further window closes, and the app does not quit.
    // The window that cancelled keeps its unsaved work — it was never asked
    // to save, and cancelling is not an admission that the work is dealt
    // with.
    //
    // Clearing `pending` is what lets a later Cmd-Q or Cmd-Shift-W start
    // over. An aborted flow that left state behind would leave the app
    // unable to ever quit again, which is a far worse outcome than the one
    // Cancel asked for.
    return Outcome {
      pending: None,
      steps: Vec::new(),
    };
  }

  match walk.flow.clone() {
    // Every window stays open until the process exits, because a later one can
    // still cancel.
    Flow::Quit { mut answered } => {
      answered.insert(label.to_string());
      drive(Flow::Quit { answered }, windows, Vec::new())
    }
    Flow::QuitStopped => drive(Flow::QuitStopped, windows, Vec::new()),
    // Close Window's whole point is to actually close each tab, so a tab that
    // has resolved its prompt is destroyed right here. The walk then has to
    // reason about the world without it.
    flow @ Flow::CloseGroup { .. } => drive(
      flow,
      &windows.destroyed(label),
      vec![Step::Destroy {
        label: label.to_string(),
      }],
    ),
  }
}

/// Works out the next thing to wait on, appending to `steps` whatever has to
/// happen before then.
fn drive(flow: Flow, windows: &Windows, mut steps: Vec<Step>) -> Outcome {
  match flow {
    Flow::QuitStopped => Outcome { pending: None, steps },
    Flow::Quit { answered } => {
      // Hygiene, not correctness: `next_dirty` already ignores these (see
      // `Windows`). Dropping them keeps the map down to the windows that
      // exist, rather than one entry per window ever opened.
      steps.extend(
        windows
          .stale()
          .iter()
          .map(|label| Step::Forget { label: label.clone() }),
      );
      match windows.next_dirty(&answered) {
        Some(label) => {
          let asking = label.to_string();
          prompt(Flow::Quit { answered }, asking, steps)
        }
        None => {
          steps.push(Step::Exit);
          Outcome { pending: None, steps }
        }
      }
    }
    // The group as it stood the moment Cmd-Shift-W was pressed, walked in
    // order. The list is never re-queried mid-walk: it came from AppKit once
    // (see `Input::StartCloseGroup`), and "which tabs did the user ask to
    // close" is settled at that press, not continuously renegotiated as tabs
    // come and go.
    Flow::CloseGroup { mut remaining } => loop {
      if remaining.is_empty() {
        // Every tab in the group has been dealt with. Note there is no
        // `Step::Exit` on this path however many windows are left: Close
        // Window closes a tab group, and whether the process then goes away
        // is the OS's own last-window-closed exit to decide.
        return Outcome { pending: None, steps };
      }
      // Taken off the list *before* being acted on, so the answer that comes
      // back later resumes from the rest rather than re-visiting this one.
      let label = remaining.remove(0);

      if !windows.is_live(&label) {
        // Already closed through some other route — its own Close Tab, the
        // traffic light, or dragged out of the group and closed — between
        // the group being captured and the walk reaching it. Nothing to
        // destroy and nobody to ask. Same staleness rule Quit's walk
        // follows, asked through the same accessor rather than re-derived.
        continue;
      }

      if !windows.is_dirty(&label) {
        // No unsaved work: close it without asking. This is the case that
        // makes `drive` a loop rather than a single decision — a group of
        // clean tabs has to close in one go, not one tab per round trip out
        // through the adapter and back.
        steps.push(Step::Destroy { label: label.clone() });
        continue;
      }

      return prompt(Flow::CloseGroup { remaining }, label, steps);
    },
  }
}

/// Asks `asking`, and leaves `flow` waiting for the answer.
fn prompt(flow: Flow, asking: String, mut steps: Vec<Step>) -> Outcome {
  steps.push(Step::Prompt {
    label: asking.clone(),
    event: flow.prompt_event(),
    repeat: false,
  });
  Outcome {
    pending: Some(Walk { flow, asking }),
    steps,
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  /// The dirty map as the frontend would have left it: label -> has unsaved
  /// work. Written out per test rather than built by a helper that shares
  /// logic with `Windows::new`, which would make these pass by construction.
  fn dirty(entries: &[(&str, bool)]) -> HashMap<String, bool> {
    entries.iter().map(|(l, d)| (l.to_string(), *d)).collect()
  }

  fn live(labels: &[&str]) -> Vec<String> {
    labels.iter().map(|l| l.to_string()).collect()
  }

  /// A quit that waits for the first window's answer.
  fn quit(asking: &str) -> Walk {
    Walk {
      flow: Flow::Quit {
        answered: BTreeSet::new(),
      },
      asking: asking.to_string(),
    }
  }

  // ---- Windows: the one place staleness is handled -----------------------

  /// The bug this rules out, in one test: a window closed through the
  /// traffic light or Close Tab leaves `true` behind in the dirty map until
  /// `WindowEvent::Destroyed` is delivered. Believing it means focusing and
  /// prompting a window that is not there — the app hangs with no visible
  /// prompt and no way to quit.
  #[test]
  fn a_dirty_window_that_no_longer_exists_is_not_dirty() {
    let windows = Windows::new(&dirty(&[("win-1", true)]), &live(&[]));

    assert!(!windows.is_dirty("win-1"));
    assert!(!windows.is_live("win-1"));
    assert_eq!(windows.next_dirty(&BTreeSet::new()), None);
    assert!(!windows.any_dirty());
    assert_eq!(windows.stale(), &["win-1".to_string()]);
  }

  // ---- Quit --------------------------------------------------------------

  /// Cmd-Q with nothing unsaved anywhere: no prompt, straight out.
  #[test]
  fn quit_with_nothing_dirty_exits_immediately() {
    let windows = Windows::new(&dirty(&[("win-1", false)]), &live(&["win-1"]));

    let outcome = advance(None, Input::StartQuit, &windows);

    assert_eq!(outcome.steps, vec![Step::Exit]);
    assert_eq!(outcome.pending, None);
  }

  /// The prompt goes to one named window, and Quit stays pending until that
  /// window answers.
  #[test]
  fn quit_prompts_the_dirty_window_and_waits() {
    let windows = Windows::new(
      &dirty(&[("win-1", false), ("win-2", true)]),
      &live(&["win-1", "win-2"]),
    );

    let outcome = advance(None, Input::StartQuit, &windows);

    assert_eq!(
      outcome.steps,
      vec![Step::Prompt {
        label: "win-2".to_string(),
        event: "menu-quit",
        repeat: false,
      }]
    );
    assert_eq!(outcome.pending, Some(quit("win-2")));
  }

  /// A dirty entry for a window that has already gone must not stop the walk
  /// — it is dropped and the flow carries on to a window that does exist.
  /// This is the hang the whole `Windows` intersection exists to prevent,
  /// asserted end to end rather than at the accessor.
  #[test]
  fn quit_forgets_a_stale_entry_and_keeps_walking() {
    let windows = Windows::new(&dirty(&[("win-gone", true), ("win-2", true)]), &live(&["win-2"]));

    let outcome = advance(None, Input::StartQuit, &windows);

    assert_eq!(
      outcome.steps,
      vec![
        Step::Forget {
          label: "win-gone".to_string(),
        },
        Step::Prompt {
          label: "win-2".to_string(),
          event: "menu-quit",
          repeat: false,
        },
      ]
    );
    assert_eq!(outcome.pending, Some(quit("win-2")));
  }

  // ---- deliver_prompt: the adapter's one judgement call -------------------

  /// The ordinary case: the window is still there, so the prompt is emitted
  /// and there is nothing to report back. Asserting that the emit *ran*, and
  /// ran with the label and the handle it was given, is the half of this that
  /// stops a fix for the race below from being "never emit anything".
  #[test]
  fn a_prompt_whose_target_is_still_there_is_emitted_and_reports_nothing() {
    let mut emitted: Vec<String> = Vec::new();

    let report = deliver_prompt("win-1".to_string(), Some("a window handle"), |label, target| {
      emitted.push(format!("{label} -> {target}"));
    });

    assert_eq!(emitted, vec!["win-1 -> a window handle".to_string()]);
    assert_eq!(report, None, "a delivered prompt leaves nothing to report");
  }

  /// The race, at the one line that can see it. A window that has gone since
  /// the `Windows` snapshot was taken must not be emitted to — `emit_to` an
  /// unknown label is silent, no answer ever comes back, and `PendingFlow`
  /// stays `Some` forever — and the observation must go back to `advance`,
  /// which is where "therefore step over it" is decided.
  ///
  /// Both halves matter. Reporting `Vanished` while still emitting would fix
  /// the stall and leave the pointless emit; suppressing the emit without
  /// reporting anything would strand the flow just as thoroughly as before.
  #[test]
  fn a_prompt_whose_target_has_gone_emits_nothing_and_reports_vanished() {
    let mut emitted: Vec<String> = Vec::new();

    let report = deliver_prompt("win-1".to_string(), None::<&str>, |label, _| {
      emitted.push(label.to_string());
    });

    assert!(
      emitted.is_empty(),
      "no window, no emit: the event would go to a label with no webview behind it"
    );
    assert_eq!(
      report,
      Some(Input::Vanished {
        label: "win-1".to_string()
      })
    );
  }

  // ---- Sequences ---------------------------------------------------------

  /// A stand-in for the app: the two pieces of world `advance` reads, plus
  /// the `PendingFlow` slot, driven exactly the way `lib.rs`'s adapter
  /// drives them.
  ///
  /// The point of these tests is that a *sequence* is where this flow's real
  /// failures live — cancel mid-walk, a window vanishing between two
  /// answers, an exit that has to survive its own re-entrant dirty check.
  /// None of those can be seen in a single call, so the harness replays a
  /// whole flow and records what happened.
  struct App {
    dirty: HashMap<String, bool>,
    live: Vec<String>,
    pending: Option<Walk>,
    /// Every step the adapter actually carried out, in order, across the
    /// whole flow. A `Prompt` the adapter declined to emit (see
    /// `vanish_before_prompt`) is not in here, because it never happened.
    log: Vec<Step>,
    exited: bool,
    /// Labels whose window is destroyed in the instant *between* the
    /// `Windows` snapshot being taken and that window's `Prompt` step being
    /// carried out. That gap is a real race — the snapshot is read once at
    /// the top of the adapter's turn, and the user can close a window at any
    /// point after it — and it is the one gap the machine cannot see on its
    /// own, since by construction every input it gets describes the world as
    /// it was, not as it is. Making it deterministic here is the only way to
    /// assert anything about it at all.
    vanish_before_prompt: BTreeSet<String>,
  }

  impl App {
    fn new(dirty_entries: &[(&str, bool)], live_labels: &[&str]) -> Self {
      App {
        dirty: dirty(dirty_entries),
        live: live(live_labels),
        pending: None,
        log: Vec::new(),
        exited: false,
        vanish_before_prompt: BTreeSet::new(),
      }
    }

    /// Arrange for `label`'s window to be gone by the time the walk tries to
    /// prompt it, while still being live in the snapshot the walk decided
    /// from. Its dirty entry is deliberately left behind when it goes, since
    /// `WindowEvent::Destroyed` has not been delivered yet — that lag is
    /// exactly what makes this a race rather than a tidy state change.
    fn vanish_before_prompt(&mut self, label: &str) -> &mut Self {
      self.vanish_before_prompt.insert(label.to_string());
      self
    }

    fn windows(&self) -> Windows {
      Windows::new(&self.dirty, &self.live)
    }

    /// One turn of the adapter's loop: ask the machine, store the new
    /// pending state, carry out the steps. Deliberately the same shape as
    /// `lib.rs`'s executor, so a step this harness cannot carry out is a
    /// step the real adapter has no business inventing either.
    fn send(&mut self, input: Input) -> &mut Self {
      let outcome = advance(self.pending.as_ref(), input, &self.windows());
      self.pending = outcome.pending;
      // An observation the adapter has to feed back before this turn is
      // over, fed in after the steps rather than during them so this mirrors
      // the real adapter, which cannot re-enter `run_flow` mid-loop.
      let mut follow_up: Option<Input> = None;
      for step in outcome.steps {
        // Whether the step actually happened. Only `Prompt` can come out
        // false: everything else is a map write or a call that tolerates a
        // window having gone.
        let mut carried_out = true;
        match &step {
          Step::Forget { label } => {
            self.dirty.remove(label);
          }
          Step::Prompt { label, event, .. } => {
            // The window is destroyed right here, after the snapshot the
            // machine decided from and before this prompt lands.
            if self.vanish_before_prompt.remove(label) {
              self.live.retain(|l| l != label);
            }
            // Through the very function the real adapter calls, not a copy of
            // it written to match. This harness has no windows, so `Some(())`
            // stands in for the `WebviewWindow` the adapter would have got
            // back and the emit does nothing observable — what is being
            // shared here is the judgement, and the judgement is all of it.
            //
            // A hand-written copy sat here until this was extracted, and it
            // meant the real adapter's arm could be deleted with every test
            // still green. See `deliver_prompt`.
            let target = self.live.contains(label).then_some(());
            follow_up = deliver_prompt(label.clone(), target, |emitted_to, ()| {
              assert_eq!(emitted_to, label.as_str(), "the prompt goes to the label the step named");
              assert!(
                *event == PROMPT_QUIT || *event == PROMPT_CLOSE_GROUP,
                "a prompt carries one of the two flows' own events, never a broadcast"
              );
            });
            // A prompt that was not delivered never happened, so it does not
            // go in the log the assertions read.
            carried_out = follow_up.is_none();
          }
          Step::Destroy { label } => {
            // The real adapter's destroy() also triggers the Destroyed
            // handler that drops the dirty entry — see design note 8.
            self.live.retain(|l| l != label);
            self.dirty.remove(label);
          }
          Step::Exit => self.exited = true,
        }
        if carried_out {
          self.log.push(step);
        }
      }
      if let Some(input) = follow_up {
        self.send(input);
      }
      self
    }

    fn answer(&mut self, label: &str, response: Response) -> &mut Self {
      self.send(Input::Resolved {
        label: label.to_string(),
        response,
      })
    }

    /// The window's frontend reports an edit, as `set_dirty` hears it.
    fn edit(&mut self, label: &str) -> &mut Self {
      self.dirty.insert(label.to_string(), true);
      self.send(Input::Edited {
        label: label.to_string(),
      })
    }

    /// The window is destroyed, and the adapter hears of it.
    fn gone(&mut self, label: &str) -> &mut Self {
      self.live.retain(|l| l != label);
      self.dirty.remove(label);
      self.send(Input::Vanished {
        label: label.to_string(),
      })
    }

    /// The labels asked so far, without repeats, which only a reloaded page
    /// takes up. In order — the walk, as the user saw it.
    fn prompted(&self) -> Vec<&str> {
      self
        .log
        .iter()
        .filter_map(|step| match step {
          Step::Prompt {
            label, repeat: false, ..
          } => Some(label.as_str()),
          _ => None,
        })
        .collect()
    }
  }

  /// The ordinary Quit: every dirty window is asked, one at a time, and the
  /// app exits once the last one answers. Nothing is destroyed along the way
  /// — a window survives a quit; the process exit is what closes it.
  #[test]
  fn quit_asks_every_dirty_window_in_turn_then_exits() {
    let mut app = App::new(
      &[("win-1", true), ("win-2", false), ("win-3", true)],
      &["win-1", "win-2", "win-3"],
    );

    app.send(Input::StartQuit);
    assert_eq!(app.prompted(), vec!["win-1"]);

    app.send(Input::Resolved {
      label: "win-1".to_string(),
      response: Response::Proceed,
    });
    assert_eq!(app.prompted(), vec!["win-1", "win-3"]);

    app.send(Input::Resolved {
      label: "win-3".to_string(),
      response: Response::Proceed,
    });

    assert_eq!(app.prompted(), vec!["win-1", "win-3"]);
    assert!(app.log.contains(&Step::Exit));
    assert!(!app.log.iter().any(|s| matches!(s, Step::Destroy { .. })));
    assert_eq!(app.pending, None);
  }

  /// Cancel is not "skip this window" — it abandons the whole flow. Nothing
  /// further is prompted, nothing closes, the app does not quit, and
  /// `pending` is cleared so a later Cmd-Q can start over. An aborted flow
  /// that left state behind would leave the app unable to ever quit again,
  /// which is a worse outcome than the one Cancel asked for.
  #[test]
  fn cancel_mid_walk_abandons_the_whole_flow() {
    let mut app = App::new(
      &[("win-1", true), ("win-2", true), ("win-3", true)],
      &["win-1", "win-2", "win-3"],
    );

    app.send(Input::StartQuit);
    app.send(Input::Resolved {
      label: "win-1".to_string(),
      response: Response::Proceed,
    });
    app.send(Input::Resolved {
      label: "win-2".to_string(),
      response: Response::Cancel,
    });

    assert_eq!(app.prompted(), vec!["win-1", "win-2"]);
    assert!(!app.log.contains(&Step::Exit));
    assert!(!app.exited);
    assert_eq!(app.pending, None, "a cancelled flow must not block the next one");
    // win-2 was never asked to save, so it stays dirty — cancelling is not
    // an admission that the work is dealt with.
    assert!(app.windows().is_dirty("win-2"));

    // And the app can still quit afterwards. That is a new quit, so it starts
    // over with every window that is still dirty.
    app.send(Input::StartQuit);
    assert_eq!(app.prompted(), vec!["win-1", "win-2", "win-1"]);
  }

  /// Don't Save, or Save, in one window and then Cancel in another. Only the
  /// frontend knows whether its document is saved, so whatever it last
  /// reported still stands and the next quit goes by that.
  #[test]
  fn cancelling_a_quit_leaves_answered_windows_as_they_reported() {
    let mut app = App::new(&[("win-1", true), ("win-2", true)], &["win-1", "win-2"]);

    app.send(Input::StartQuit);
    app.answer("win-1", Response::Proceed); // Don't Save: still reports dirty
    app.answer("win-2", Response::Cancel); // or its save failed

    assert!(!app.exited);
    assert!(app.windows().is_dirty("win-1"), "the discarded edits are still on screen");
    assert!(app.windows().is_dirty("win-2"));

    app.send(Input::StartQuit);
    app.answer("win-1", Response::Proceed);
    app.answer("win-2", Response::Proceed);

    assert_eq!(app.prompted(), vec!["win-1", "win-2", "win-1", "win-2"]);
    assert!(app.exited);
  }

  /// A window whose changes were discarded stays dirty until the process
  /// exits, and is still asked only once.
  #[test]
  fn a_quit_asks_no_window_twice() {
    let mut app = App::new(
      &[("win-1", true), ("win-2", true), ("win-3", true)],
      &["win-1", "win-2", "win-3"],
    );

    app.send(Input::StartQuit);
    app.answer("win-1", Response::Proceed);
    app.answer("win-2", Response::Proceed);
    app.answer("win-3", Response::Proceed);

    assert_eq!(app.prompted(), vec!["win-1", "win-2", "win-3"]);
    assert!(app.exited);
    assert_eq!(app.pending, None);
  }

  /// A window that answered can be closed while the next one is being asked.
  #[test]
  fn an_answered_window_that_closes_does_not_hold_up_the_quit() {
    let mut app = App::new(&[("win-1", true), ("win-2", true)], &["win-1", "win-2"]);

    app.send(Input::StartQuit);
    app.answer("win-1", Response::Proceed);
    app.live.retain(|l| l != "win-1");
    app.answer("win-2", Response::Proceed);

    assert_eq!(app.prompted(), vec!["win-1", "win-2"]);
    assert!(app.exited);
  }

  /// An answer covers the changes there were when it was given. An edit made
  /// after it can be neither lost to the exit nor asked about again in the
  /// same quit, so the quit stops once the open prompt is answered.
  #[test]
  fn an_edit_in_an_answered_window_stops_the_quit() {
    let mut app = App::new(&[("win-1", true), ("win-2", true)], &["win-1", "win-2"]);

    app.send(Input::StartQuit);
    app.answer("win-1", Response::Proceed);
    app.edit("win-1");
    app.send(Input::StartQuit);
    assert_eq!(app.prompted(), vec!["win-1", "win-2"], "win-2's prompt is still open");

    app.answer("win-2", Response::Proceed);
    assert_eq!(app.prompted(), vec!["win-1", "win-2"]);
    assert!(!app.exited);
    assert_eq!(app.pending, None);
    assert!(app.windows().is_dirty("win-1"));

    app.send(Input::StartQuit);
    assert_eq!(app.prompted(), vec!["win-1", "win-2", "win-1"]);
  }

  /// The prompt was sent, and its window goes before it can answer.
  #[test]
  fn a_window_destroyed_while_asked_lets_the_quit_go_on() {
    let mut app = App::new(&[("win-1", true), ("win-2", true)], &["win-1", "win-2"]);

    app.send(Input::StartQuit);
    app.gone("win-1");
    assert_eq!(app.prompted(), vec!["win-1", "win-2"]);

    app.gone("win-2");
    assert!(app.exited);
    assert_eq!(app.pending, None);
  }

  #[test]
  fn a_tab_destroyed_while_asked_lets_the_group_close() {
    let mut app = App::new(
      &[("win-1", true), ("win-2", false), ("win-3", false)],
      &["win-1", "win-2", "win-3"],
    );

    app.send(Input::StartCloseGroup {
      group: live(&["win-1", "win-2"]),
    });
    app.gone("win-1");

    assert_eq!(app.live, vec!["win-3".to_string()]);
    assert_eq!(app.pending, None);
    assert!(!app.exited);
  }

  /// Only the window being asked can hold up a flow, so another one going
  /// changes nothing. Going on would ask the first one again.
  #[test]
  fn another_window_going_does_not_move_a_flow_on() {
    for start in [
      Input::StartQuit,
      Input::StartCloseGroup {
        group: live(&["win-1", "win-2"]),
      },
    ] {
      let mut app = App::new(
        &[("win-1", true), ("win-2", true), ("win-3", false)],
        &["win-1", "win-2", "win-3"],
      );
      app.send(start);
      app.gone("win-3");
      assert_eq!(app.prompted(), vec!["win-1"]);
      assert!(app.pending.is_some());
    }
  }

  /// An answer that was on its way when its window went arrives after the flow
  /// has moved on to the next one, and is not that one's answer.
  #[test]
  fn a_late_answer_does_not_stand_in_for_the_window_being_asked() {
    for response in [Response::Proceed, Response::Cancel] {
      let mut app = App::new(&[("win-1", true), ("win-2", true)], &["win-1", "win-2"]);
      app.send(Input::StartQuit);
      app.gone("win-1");
      app.answer("win-1", response);

      assert_eq!(app.prompted(), vec!["win-1", "win-2"]);
      assert!(app.pending.is_some(), "win-2 has yet to answer");
      assert!(!app.exited);
    }
  }

  /// A page that was reloaded has lost the prompt and will not answer. Another
  /// press sends it again, marked so that a page which still has it on screen
  /// takes no notice.
  #[test]
  fn another_press_repeats_the_prompt_of_the_running_flow() {
    let starts = [
      (Input::StartQuit, PROMPT_QUIT),
      (
        Input::StartCloseGroup {
          group: live(&["win-1"]),
        },
        PROMPT_CLOSE_GROUP,
      ),
    ];
    for (start, event) in starts {
      let mut app = App::new(&[("win-1", true)], &["win-1"]);
      app.send(start);
      let running = app.pending.clone();
      app.send(Input::StartQuit);

      assert_eq!(app.pending, running);
      assert_eq!(
        app.log.last(),
        Some(&Step::Prompt {
          label: "win-1".to_string(),
          event,
          repeat: true,
        })
      );
      app.answer("win-1", Response::Proceed);
      assert_eq!(app.pending, None);
    }
  }

  /// The same goes for an edit that was on its way: there is no window left to
  /// ask about it.
  #[test]
  fn a_late_edit_from_a_window_that_has_gone_does_not_stop_the_quit() {
    let mut app = App::new(&[("win-1", true), ("win-2", true)], &["win-1", "win-2"]);

    app.send(Input::StartQuit);
    app.answer("win-1", Response::Proceed);
    app.gone("win-1");
    app.edit("win-1");
    app.answer("win-2", Response::Proceed);

    assert!(app.exited);
  }

  /// Edits elsewhere are no reason to stop: that window has yet to be asked.
  #[test]
  fn an_edit_in_a_window_not_yet_asked_does_not_stop_the_quit() {
    let mut app = App::new(&[("win-1", true), ("win-2", false)], &["win-1", "win-2"]);

    app.send(Input::StartQuit);
    app.edit("win-2");
    app.answer("win-1", Response::Proceed);
    app.answer("win-2", Response::Proceed);

    assert_eq!(app.prompted(), vec!["win-1", "win-2"]);
    assert!(app.exited);
  }

  /// A window can vanish between two answers — the user closes it through
  /// the traffic light while another window's prompt is up. The walk must
  /// step over it rather than stalling on a prompt nobody can see.
  #[test]
  fn a_window_that_vanishes_mid_walk_is_stepped_over() {
    let mut app = App::new(&[("win-1", true), ("win-2", true)], &["win-1", "win-2"]);

    app.send(Input::StartQuit);
    assert_eq!(app.prompted(), vec!["win-1"]);

    // win-2 goes away while win-1's prompt is still open. Its dirty entry
    // is deliberately left behind: `Destroyed` has not been delivered yet,
    // which is exactly the race this has to survive.
    app.live.retain(|l| l != "win-2");

    app.send(Input::Resolved {
      label: "win-1".to_string(),
      response: Response::Proceed,
    });

    assert_eq!(app.prompted(), vec!["win-1"], "win-2 no longer exists to prompt");
    assert!(app.log.contains(&Step::Forget {
      label: "win-2".to_string()
    }));
    assert!(app.exited);
  }

  /// The narrower version of the same race, and the one that used to strand
  /// the app: the window is still live when the snapshot is taken and gone by
  /// the time its own `Prompt` step is carried out.
  ///
  /// Emitting into that gap is silent. The event goes to a label with no
  /// webview behind it, no answer ever comes back, `PendingFlow` stays
  /// `Some`, and the re-entrancy guard — doing exactly its job — then refuses
  /// every later Cmd-Q. The app cannot be quit from its own menu and shows
  /// nothing explaining why, which is the same "unquittable process" class of
  /// failure as design note 8 in apps/desktop/README.md.
  ///
  /// The fix keeps the judgement here rather than in the adapter: the adapter
  /// re-checks liveness before emitting and reports what it saw
  /// (`Input::Vanished`), and this module decides what that means — step over
  /// it, carry on down the list, and still reach `Exit`.
  #[test]
  fn a_window_that_dies_between_the_snapshot_and_its_prompt_does_not_strand_the_flow() {
    let mut app = App::new(&[("win-1", true), ("win-2", true)], &["win-1", "win-2"]);
    app.vanish_before_prompt("win-1");

    app.send(Input::StartQuit);

    // win-1 was the machine's choice, and it was the right one from the
    // snapshot it had. What must not happen is a prompt emitted into the
    // void and a walk that stops there.
    assert_eq!(
      app.prompted(),
      vec!["win-2"],
      "win-1 had gone by the time its prompt ran: the walk must move on to win-2"
    );
    assert_eq!(app.pending, Some(quit("win-2")), "still waiting on win-2's answer");
    assert!(
      app.log.contains(&Step::Forget {
        label: "win-1".to_string()
      }),
      "the dead window's dirty entry is dropped on the way past"
    );

    app.send(Input::Resolved {
      label: "win-2".to_string(),
      response: Response::Proceed,
    });

    assert_eq!(app.prompted(), vec!["win-2"]);
    assert!(app.exited, "the quit must still complete");
    assert_eq!(app.pending, None, "and must not leave a flow pending forever");
  }

  /// The same race on the Close Window walk, where the consequence is
  /// different but no better: the group stops halfway, with tabs the user
  /// asked to close still open and no flow left that will ever close them.
  #[test]
  fn a_tab_that_dies_between_the_snapshot_and_its_prompt_does_not_strand_the_group() {
    let mut app = App::new(
      &[("win-1", true), ("win-2", true), ("win-3", false)],
      &["win-1", "win-2", "win-3"],
    );
    app.vanish_before_prompt("win-1");

    app.send(Input::StartCloseGroup {
      group: live(&["win-1", "win-2", "win-3"]),
    });

    assert_eq!(
      app.prompted(),
      vec!["win-2"],
      "win-1 closed itself; the walk carries on to the next tab in the group"
    );

    app.send(Input::Resolved {
      label: "win-2".to_string(),
      response: Response::Proceed,
    });

    assert_eq!(app.live, Vec::<String>::new(), "the whole group still closes");
    assert_eq!(app.pending, None);
    assert!(!app.log.contains(&Step::Exit), "closing a group never quits the app");
  }

  /// The re-entrancy trap, and the reason both flows go through one
  /// function. Cmd-Q pressed twice — whether the OS re-delivers the
  /// keystroke or the user genuinely presses it again while the first
  /// press's prompt is still open — must not start a second walk on top of
  /// the first. A second walk would re-prompt a window that is already
  /// showing a prompt.
  #[test]
  fn a_second_quit_press_does_not_restart_the_walk() {
    let mut app = App::new(&[("win-1", true), ("win-2", true)], &["win-1", "win-2"]);

    app.send(Input::StartQuit);
    app.send(Input::StartQuit);
    app.send(Input::StartQuit);

    assert_eq!(app.prompted(), vec!["win-1"]);
    assert_eq!(app.pending, Some(quit("win-1")), "the first walk is left running");
  }

  /// Same guard across the two flows: Close Window pressed during a Quit
  /// walk, and Quit pressed during a Close Window walk, are both ignored.
  /// This is the case a second, near-identical copy of the walk would have
  /// missed — each copy would only have guarded against itself.
  #[test]
  fn the_two_flows_do_not_stack_on_each_other() {
    let mut quitting = App::new(&[("win-1", true)], &["win-1", "win-2"]);
    quitting.send(Input::StartQuit);
    quitting.send(Input::StartCloseGroup {
      group: live(&["win-1", "win-2"]),
    });

    assert_eq!(quitting.prompted(), vec!["win-1"]);
    assert_eq!(quitting.pending, Some(quit("win-1")));
    assert!(!quitting.log.iter().any(|s| matches!(s, Step::Destroy { .. })));

    let mut closing = App::new(&[("win-1", true), ("win-2", true)], &["win-1", "win-2"]);
    closing.send(Input::StartCloseGroup {
      group: live(&["win-1"]),
    });
    closing.send(Input::StartQuit);

    assert_eq!(closing.prompted(), vec!["win-1"]);
    assert_eq!(
      closing.pending,
      Some(Walk {
        flow: Flow::CloseGroup { remaining: vec![] },
        asking: "win-1".to_string(),
      }),
      "the close walk is left running, at the point it had reached"
    );
    assert!(!closing.log.contains(&Step::Exit));
  }

  // ---- Close Window (the tab-group walk) ---------------------------------

  /// Clean tabs close without being asked anything, and they close in one
  /// go rather than one per round trip — the whole group goes in a single
  /// advance.
  #[test]
  fn close_group_destroys_every_clean_tab_without_prompting() {
    let mut app = App::new(
      &[("win-1", false), ("win-2", false)],
      &["win-1", "win-2", "other"],
    );

    app.send(Input::StartCloseGroup {
      group: live(&["win-1", "win-2"]),
    });

    assert!(app.prompted().is_empty());
    assert_eq!(
      app.log,
      vec![
        Step::Destroy {
          label: "win-1".to_string()
        },
        Step::Destroy {
          label: "win-2".to_string()
        },
      ]
    );
    assert_eq!(app.pending, None);
    // A window outside the group is untouched: Close Window closes a tab
    // group, not the app.
    assert_eq!(app.live, vec!["other".to_string()]);
    assert!(!app.log.contains(&Step::Exit));
  }

  /// The dirty tab in the middle of a group stops the walk, is prompted with
  /// Close Window's own event (never Quit's — the frontend does something
  /// different with each, because a window survives a quit and does not
  /// survive this), and is destroyed once it answers. The walk then picks up
  /// from where it left off.
  #[test]
  fn close_group_prompts_a_dirty_tab_then_destroys_it_and_carries_on() {
    let mut app = App::new(
      &[("win-1", false), ("win-2", true), ("win-3", false)],
      &["win-1", "win-2", "win-3"],
    );

    app.send(Input::StartCloseGroup {
      group: live(&["win-1", "win-2", "win-3"]),
    });

    assert_eq!(
      app.log,
      vec![
        Step::Destroy {
          label: "win-1".to_string()
        },
        Step::Prompt {
          label: "win-2".to_string(),
          event: "menu-close-window-group",
          repeat: false,
        },
      ],
      "the walk stops at the first dirty tab, with win-3 untouched"
    );
    assert!(app.live.contains(&"win-3".to_string()));

    app.send(Input::Resolved {
      label: "win-2".to_string(),
      response: Response::Proceed,
    });

    assert_eq!(app.live, Vec::<String>::new());
    assert_eq!(app.pending, None);
    assert!(
      !app.log.contains(&Step::Exit),
      "closing a group never quits the app"
    );
  }

  /// Cancelling one tab's prompt leaves the rest of the group open — the
  /// same "abort the whole flow" rule Quit has, and the reason both go
  /// through one `resolved`.
  #[test]
  fn cancelling_one_tab_leaves_the_rest_of_the_group_open() {
    let mut app = App::new(&[("win-1", true), ("win-2", false)], &["win-1", "win-2"]);

    app.send(Input::StartCloseGroup {
      group: live(&["win-1", "win-2"]),
    });
    app.send(Input::Resolved {
      label: "win-1".to_string(),
      response: Response::Cancel,
    });

    assert_eq!(app.live, vec!["win-1".to_string(), "win-2".to_string()]);
    assert_eq!(app.pending, None);
  }

  /// A tab that left the group between the group being captured and the
  /// walk reaching it — closed through its own Close Tab, or dragged out and
  /// closed — is stepped over. Nothing to destroy, nobody to ask. This is
  /// the same staleness rule Quit's walk uses, asked through the same
  /// accessor rather than re-derived here.
  #[test]
  fn close_group_steps_over_a_tab_that_has_already_gone() {
    let mut app = App::new(&[("win-2", true)], &["win-2"]);

    app.send(Input::StartCloseGroup {
      group: live(&["win-1", "win-2"]),
    });

    assert_eq!(
      app.log,
      vec![Step::Prompt {
        label: "win-2".to_string(),
        event: "menu-close-window-group",
        repeat: false,
      }],
      "win-1 is gone: no destroy, no prompt"
    );
  }

  /// Closing the last group leaves the app running with no windows: Close
  /// Window never exits by itself. Whether the process then goes away is
  /// the OS's "last window closed" exit, which `ExitRequested` handles on
  /// its own terms — and by then nothing live is dirty.
  #[test]
  fn close_group_never_exits_the_app_itself() {
    let mut app = App::new(&[("win-1", true)], &["win-1"]);

    app.send(Input::StartCloseGroup {
      group: live(&["win-1"]),
    });
    app.send(Input::Resolved {
      label: "win-1".to_string(),
      response: Response::Proceed,
    });

    assert!(!app.log.contains(&Step::Exit));
    assert!(!app.windows().any_dirty());
  }
}
