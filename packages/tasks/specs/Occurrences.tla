---- MODULE Occurrences ----
(***************************************************************************)
(* The lifecycle of one recurring task's occurrences, as the task worker   *)
(* drives them. See "Model checking" in docs/tasks.md.                     *)
(*                                                                         *)
(* Steps that hold the repository's command lock (claim, reconcile,        *)
(* commands) are atomic here, except cancel-task, which runs three steps   *)
(* while holding it. executeOccurrence runs outside the lock, so its steps *)
(* interleave with everything else. Crash can happen between any two      *)
(* steps.                                                                  *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS
    MaxSlots,          \* due slots of the task
    MaxRuns,           \* runs that can be created, bounding retries
    MaxStops,          \* worker stops and crashes, so liveness can be checked
    RetryChecksActive, \* retry refuses while the task has an active occurrence
    SweepAbandoned     \* reconcileWaiting ends runs that no occurrence waits for

Slots == 1..MaxSlots
Runs == 1..MaxRuns
NoSlot == 0
NoRun == 0

OccStatus == {"unqueued", "skipped", "pending", "running", "completed", "failed",
              "interrupted", "cancelled"}
Active == {"pending", "running"}
Retryable == {"failed", "interrupted", "cancelled"}

\* "parked": running with a pending approval (reads as waiting).
\* "decided": running with a decided approval whose call has not run yet.
RunStatus == {"unused", "running", "parked", "decided", "completed", "failed", "interrupted"}
Parked == {"parked", "decided"}

VARIABLES
    owner,   \* "worker", "cli" (a local command with no worker), or "down"
    occ,     \* job_occurrences rows: status and run_id
    run,     \* runs rows, with the approval folded into the status
    fiber,   \* the worker's active executeOccurrence fiber
    cancel,  \* the worker's cancel-task command, while it holds the lock
    stops    \* worker stops and crashes so far

vars == <<owner, occ, run, fiber, cancel, stops>>

NoFiber == [mode |-> "idle", slot |-> NoSlot, run |-> NoRun, pc |-> "idle", out |-> "none"]
NoCancel == [step |-> "idle", slot |-> NoSlot, run |-> NoRun]

TypeOK ==
    /\ owner \in {"worker", "cli", "down"}
    /\ occ \in [Slots -> [st : OccStatus, run : Runs \cup {NoRun}]]
    /\ run \in [Runs -> RunStatus]
    /\ fiber \in [mode : {"idle", "send", "resume"}, slot : Slots \cup {NoSlot},
                  run : Runs \cup {NoRun}, pc : {"idle", "claimed", "started", "linked", "exited"},
                  out : {"none", "completed", "failed", "parked"}]
    /\ cancel \in [step : {"idle", "committed", "interrupted"}, slot : Slots \cup {NoSlot},
                   run : Runs \cup {NoRun}]
    /\ stops \in 0..MaxStops

Busy == \E s \in Slots : occ[s].st \in Active

\* The command lock is free and the worker owns the store.
Free == owner = "worker" /\ cancel = NoCancel

ResumeReady(s) ==
    /\ occ[s].st = "running"
    /\ occ[s].run # NoRun
    /\ run[occ[s].run] = "decided"
    /\ fiber.slot # s

\* Store recovery, then TaskRepository.recover, when a new owner opens the store.
Recovered(o, r) ==
    LET kept == [q \in Runs |-> IF r[q] = "running" THEN "interrupted" ELSE r[q]]
        settle(row) ==
            IF row.st # "running" THEN row
            ELSE IF row.run # NoRun /\ kept[row.run] \in Parked THEN row
            ELSE IF row.run # NoRun /\ kept[row.run] = "completed" THEN [row EXCEPT !.st = "completed"]
            ELSE IF row.run # NoRun /\ kept[row.run] = "failed" THEN [row EXCEPT !.st = "failed"]
            ELSE [row EXCEPT !.st = "interrupted"]
    IN <<[s \in Slots |-> settle(o[s])], kept>>

Init ==
    /\ owner = "worker"
    /\ occ = [s \in Slots |-> [st |-> "unqueued", run |-> NoRun]]
    /\ run = [r \in Runs |-> "unused"]
    /\ fiber = NoFiber
    /\ cancel = NoCancel
    /\ stops = 0

(* reconcileTasks: the next due slot is queued, or skipped while busy. *)
Queue(s) ==
    /\ Free
    /\ occ[s].st = "unqueued"
    /\ \A t \in 1..(s - 1) : occ[t].st # "unqueued"
    /\ occ' = [occ EXCEPT ![s].st = IF Busy THEN "skipped" ELSE "pending"]
    /\ UNCHANGED <<stops, owner, run, fiber, cancel>>

(* repo.claim and forking executeOccurrence. reconcileWaiting runs first under *)
(* the same permit and a resumable occurrence wins.                           *)
Claim(s) ==
    /\ Free
    /\ fiber = NoFiber
    /\ ~\E t \in Slots : ResumeReady(t)
    /\ occ[s].st = "pending"
    /\ occ' = [occ EXCEPT ![s].st = "running"]
    /\ fiber' = [NoFiber EXCEPT !.mode = "send", !.slot = s, !.pc = "claimed"]
    /\ UNCHANGED <<stops, owner, run, cancel>>

(* Session creation or agent setup fails before a run exists. *)
FailBeforeRun ==
    /\ owner = "worker"
    /\ fiber.pc = "claimed"
    /\ fiber' = [fiber EXCEPT !.pc = "exited", !.out = "failed"]
    /\ UNCHANGED <<stops, owner, occ, run, cancel>>

(* agent.send queues and starts a run. *)
StartRun ==
    /\ owner = "worker"
    /\ fiber.pc = "claimed"
    /\ \E r \in Runs :
        /\ run[r] = "unused"
        /\ \A q \in 1..(r - 1) : run[q] # "unused"
        /\ run' = [run EXCEPT ![r] = "running"]
        /\ fiber' = [fiber EXCEPT !.pc = "started", !.run = r]
    /\ UNCHANGED <<stops, owner, occ, cancel>>

(* The "started" event: repo.link saves the run ID, with no status guard. *)
LinkRun ==
    /\ owner = "worker"
    /\ fiber.pc = "started"
    /\ occ' = [occ EXCEPT ![fiber.slot].run = fiber.run]
    /\ fiber' = [fiber EXCEPT !.pc = "linked"]
    /\ UNCHANGED <<stops, owner, run, cancel>>

(* The run completes, fails, or parks on an approval while the fiber streams it. *)
RunEnds(out) ==
    /\ owner = "worker"
    /\ fiber.pc = "linked"
    /\ run[fiber.run] = "running"
    /\ run' = [run EXCEPT ![fiber.run] = out]
    /\ fiber' = [fiber EXCEPT !.pc = "exited", !.out = out]
    /\ UNCHANGED <<stops, owner, occ, cancel>>

(* executeOccurrence's onExit: a parked run leaves the occurrence running.     *)
(* Otherwise repo.finish, which changes only a running occurrence.              *)
Finish ==
    /\ owner = "worker"
    /\ fiber.pc = "exited"
    /\ occ' = IF fiber.out # "parked" /\ occ[fiber.slot].st = "running"
              THEN [occ EXCEPT ![fiber.slot].st = fiber.out]
              ELSE occ
    /\ fiber' = NoFiber
    /\ UNCHANGED <<stops, owner, run, cancel>>

(* reconcileWaiting settles a running occurrence that no fiber is executing. *)
Settle(s) ==
    /\ Free
    /\ occ[s].st = "running"
    /\ fiber.slot # s
    /\ LET r == occ[s].run
           status == IF r = NoRun THEN "none" ELSE run[r]
       IN /\ status \notin Parked
          /\ occ' = [occ EXCEPT ![s].st =
                       IF status \in {"completed", "failed"} THEN status ELSE "interrupted"]
    /\ UNCHANGED <<stops, owner, run, fiber, cancel>>

(* reconcileWaiting returns a decided occurrence and the worker resumes its run. *)
Resume(s) ==
    /\ Free
    /\ fiber = NoFiber
    /\ ResumeReady(s)
    /\ run' = [run EXCEPT ![occ[s].run] = "running"]
    /\ fiber' = [NoFiber EXCEPT !.mode = "resume", !.slot = s, !.run = occ[s].run, !.pc = "linked"]
    /\ UNCHANGED <<stops, owner, occ, cancel>>

(* The owner answers the approval prompt through a gateway or web chat. *)
Decide(r) ==
    /\ owner = "worker"
    /\ run[r] = "parked"
    /\ run' = [run EXCEPT ![r] = "decided"]
    /\ UNCHANGED <<stops, owner, occ, fiber, cancel>>

(* store.expireApprovals fails a run whose pending approval expired. *)
ExpireApproval(r) ==
    /\ owner = "worker"
    /\ run[r] = "parked"
    /\ run' = [run EXCEPT ![r] = "failed"]
    /\ UNCHANGED <<stops, owner, occ, fiber, cancel>>

(* Worker cancel-task, step 1: repo.cancel commits, then the handler reads the row. *)
CancelCommit(s) ==
    /\ Free
    /\ occ[s].st \in Active
    /\ occ' = [occ EXCEPT ![s].st = "cancelled"]
    /\ cancel' = [step |-> "committed", slot |-> s, run |-> occ[s].run]
    /\ UNCHANGED <<stops, owner, run, fiber>>

(* Step 2: interrupting the active fiber stops its run, and its onExit finish  *)
(* changes nothing because the occurrence is no longer running.               *)
CancelInterrupt ==
    /\ owner = "worker"
    /\ cancel.step = "committed"
    /\ IF fiber.slot = cancel.slot
       THEN /\ run' = IF fiber.run # NoRun /\ run[fiber.run] = "running"
                      THEN [run EXCEPT ![fiber.run] = "interrupted"]
                      ELSE run
            /\ fiber' = NoFiber
       ELSE UNCHANGED <<stops, run, fiber>>
    /\ cancel' = [cancel EXCEPT !.step = "interrupted"]
    /\ UNCHANGED <<stops, owner, occ>>

(* Step 3: endWaitingRun interrupts a waiting or running run. *)
CancelEndRun ==
    /\ owner = "worker"
    /\ cancel.step = "interrupted"
    /\ run' = IF cancel.run # NoRun /\ run[cancel.run] \in {"running"} \cup Parked
              THEN [run EXCEPT ![cancel.run] = "interrupted"]
              ELSE run
    /\ cancel' = NoCancel
    /\ UNCHANGED <<stops, owner, occ, fiber>>

(* cancel-task run in-process by the CLI while no worker owns the store. *)
LocalCancel(s) ==
    /\ owner = "cli"
    /\ occ[s].st \in Active
    /\ occ' = [occ EXCEPT ![s].st = "cancelled"]
    /\ UNCHANGED <<stops, owner, run, fiber, cancel>>

(* retry-task, from the worker or in-process. It reuses the occurrence row. *)
Retry(s) ==
    /\ Free \/ owner = "cli"
    /\ occ[s].st \in Retryable
    /\ RetryChecksActive => ~Busy
    /\ occ' = [occ EXCEPT ![s] = [st |-> "pending", run |-> NoRun]]
    /\ UNCHANGED <<stops, owner, run, fiber, cancel>>

(* The owner process stops at any point. Nothing it held in memory survives. *)
Crash ==
    /\ owner # "down"
    /\ stops < MaxStops
    /\ owner' = "down"
    /\ stops' = stops + 1
    /\ fiber' = NoFiber
    /\ cancel' = NoCancel
    /\ UNCHANGED <<stops, occ, run>>

(* The worker stops cleanly. Interrupting the active fiber stops its run, and *)
(* its onExit finishes the occurrence as interrupted unless the run parked.   *)
Stop ==
    /\ owner = "worker"
    /\ stops < MaxStops
    /\ owner' = "down"
    /\ stops' = stops + 1
    /\ run' = IF fiber.run # NoRun /\ run[fiber.run] = "running"
              THEN [run EXCEPT ![fiber.run] = "interrupted"]
              ELSE run
    /\ occ' = IF fiber # NoFiber /\ fiber.out # "parked" /\ occ[fiber.slot].st = "running"
              THEN [occ EXCEPT ![fiber.slot].st = "interrupted"]
              ELSE occ
    /\ fiber' = NoFiber
    /\ cancel' = NoCancel

(* A worker or an in-process CLI command opens the store and recovers it. *)
Open(as) ==
    /\ owner = "down"
    /\ owner' = as
    /\ occ' = Recovered(occ, run)[1]
    /\ run' = Recovered(occ, run)[2]
    /\ UNCHANGED <<stops, fiber, cancel>>

(* The in-process CLI command finishes and releases the store. *)
CloseCli ==
    /\ owner = "cli"
    /\ owner' = "down"
    /\ UNCHANGED <<stops, occ, run, fiber, cancel>>

(* reconcileWaiting ends a parked scheduled run that no running occurrence *)
(* points at (repo.abandonedRuns and endWaitingRun).                       *)
Sweep(r) ==
    /\ SweepAbandoned
    /\ Free
    /\ run[r] \in Parked
    /\ ~\E s \in Slots : occ[s].st = "running" /\ occ[s].run = r
    /\ run' = [run EXCEPT ![r] = "interrupted"]
    /\ UNCHANGED <<stops, owner, occ, fiber, cancel>>

Next ==
    \/ \E s \in Slots : Queue(s) \/ Claim(s) \/ Settle(s) \/ Resume(s)
                        \/ CancelCommit(s) \/ LocalCancel(s) \/ Retry(s)
    \/ \E out \in {"completed", "failed", "parked"} : RunEnds(out)
    \/ \E r \in Runs : Decide(r) \/ ExpireApproval(r) \/ Sweep(r)
    \/ FailBeforeRun \/ StartRun \/ LinkRun \/ Finish
    \/ CancelInterrupt \/ CancelEndRun
    \/ Crash \/ Stop \/ Open("worker") \/ Open("cli") \/ CloseCli

Spec == Init /\ [][Next]_vars

\* Time passes and the worker keeps working: approvals expire, runs end, and a
\* stopped store is eventually opened by a worker. The owner may never answer.
\* The worker's one-second tick makes its reconcile steps strongly fair: owner
\* commands that hold the lock cannot starve them forever.
FairSpec ==
    /\ Spec
    /\ WF_vars(\E out \in {"completed", "failed", "parked"} : RunEnds(out))
    /\ WF_vars(FailBeforeRun \/ StartRun \/ LinkRun \/ Finish)
    /\ WF_vars(CancelInterrupt \/ CancelEndRun \/ CloseCli)
    /\ \A r \in Runs : SF_vars(ExpireApproval(r)) /\ SF_vars(Sweep(r))
    /\ \A s \in Slots : SF_vars(Settle(s)) /\ SF_vars(Resume(s))
    /\ SF_vars(Open("worker"))

-----------------------------------------------------------------------------
(* Properties *)

\* The unique index one_pending_job_occurrence is never hit: a violation would
\* abort the transaction and fail the timer or the command.
OneActiveOccurrence == Cardinality({s \in Slots : occ[s].st \in Active}) <= 1

\* A completed occurrence points at the run that completed, never at a stale one.
CompletedHasCompletedRun ==
    \A s \in Slots : occ[s].st = "completed" => occ[s].run # NoRun /\ run[occ[s].run] = "completed"

\* The fiber only executes a running occurrence, except while cancel-task holds the lock.
FiberExecutesRunning ==
    fiber.mode # "idle" /\ cancel.slot # fiber.slot => occ[fiber.slot].st = "running"

\* While an owner is up, only the active fiber drives a running run.
OnlyFiberRuns ==
    owner # "down" => \A r \in Runs : run[r] = "running" => fiber.run = r

\* A run waiting for approval, or approved but not resumed, eventually ends:
\* resumed through its occurrence, expired, or ended once nothing waits for it.
ParkedRunsEnd == \A r \in Runs : run[r] \in Parked ~> run[r] \notin Parked
====
