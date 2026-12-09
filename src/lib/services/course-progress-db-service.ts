import type { getSql } from "@/lib/db";
import { PASS_THRESHOLD_PERCENT, isPassingScore, SCORE_QUIZ_RETAKE_MARKER } from "@/lib/constants";
import {
  buildCourseResumeCheckpoint,
  parseCourseResumeCheckpoint,
  type CourseResumeCheckpoint,
} from "@/lib/course-resume";
import { consumeApprovedRetakeDb } from "@/lib/services/course-review-db-service";
import {
  computeScoreFromAnswers,
  countMcqAnswers,
  resolveDisplayScorePercent,
} from "@/lib/progress-score";
import { validateMcqSelection } from "@/lib/mcq-multi-select";
import { getCachedCorrectOptionId } from "@/lib/services/mcq-answer-cache";
import {
  getLearnerProgressSnapshot,
  invalidateLearnerProgressSnapshot,
  setLearnerProgressSnapshot,
} from "@/lib/learner-progress-cache";

type Sql = ReturnType<typeof getSql>;

export type ProgressRow = {
  user_email: string;
  module_id: string;
  module_title: string;
  batch_id: string;
  current_slide: number;
  total_slides: number;
  status: string;
  warning_count: number;
  retake_count: number;
  mcq_correct: number;
  mcq_total: number;
  score_percent: number | null;
  mcq_answers: Record<string, boolean>;
  failed_reason: string | null;
  completed_at: string | null;
};

export type ProgressActivityContext = {
  lastAccessedAt?: string | null;
  currentSlide?: number;
  answerCount?: number;
  warningCount?: number;
};

/** True when the learner has genuinely engaged with the assessment (not just opened the URL). */
export function hasMeaningfulAttemptActivity(
  activity: ProgressActivityContext,
): boolean {
  return (
    (activity.answerCount ?? 0) > 0 ||
    (activity.warningCount ?? 0) > 0 ||
    (activity.currentSlide ?? 0) > 0
  );
}

/**
 * Display status for admin analytics and batch marks.
 * Never maps proctor `failed` to `in_progress`. Treats idle opens as `not_started`.
 */
export function normalizeProgressStatus(
  status: string | null | undefined,
  scorePercent: number | null,
  completedAt?: string | null,
  activity?: ProgressActivityContext,
): string {
  const s = status ?? "not_started";
  if (s === "permanently_failed") return "permanently_failed";
  if (s === "completed" || completedAt) return "completed";
  if (s === "failed") return "failed";

  const engaged = hasMeaningfulAttemptActivity(activity ?? {});

  if (s === "not_started" && !engaged) return "not_started";
  if (s === "in_progress" && !engaged) return "not_started";
  if (engaged || s === "in_progress") return "in_progress";
  return s;
}

/** Clear or fix scores that do not match stored MCQ answers. */
export async function reconcileInvalidProgressScores(sql: Sql): Promise<number> {
  const cleared = await sql`
    UPDATE course_progress
    SET score_percent = NULL,
        failed_reason = NULL,
        updated_at = NOW()
    WHERE score_percent IS NOT NULL
      AND status NOT IN ('completed', 'permanently_failed')
      AND (
        (
          COALESCE(mcq_correct, 0) = 0
          AND (mcq_answers IS NULL OR mcq_answers = '{}'::jsonb)
        )
        OR (
          COALESCE(mcq_correct, 0) = 0
          AND score_percent > 0
        )
      )
    RETURNING id
  `;

  const mismatched = await sql`
    SELECT id, mcq_answers, mcq_total, mcq_correct, score_percent, status
    FROM course_progress
    WHERE score_percent IS NOT NULL
      AND status NOT IN ('permanently_failed')
      AND mcq_answers IS NOT NULL
      AND mcq_answers::text <> '{}'
  `;

  let fixed = 0;
  for (const row of mismatched) {
    const answers = parseMcqAnswers(row.mcq_answers);
    const assignedTotal = Number(row.mcq_total ?? 0);
    const { mcqCorrect, mcqTotal, scorePercent } = computeScoreFromAnswers(
      answers,
      assignedTotal,
    );
    const stored = Number(row.score_percent);
    const status = row.status as string;
    const shouldStore =
      status === "completed" ||
      countMcqAnswers(answers) > 0 ||
      scorePercent === 0;

    if (!shouldStore && stored > 0) {
      await sql`
        UPDATE course_progress
        SET score_percent = NULL, failed_reason = NULL, updated_at = NOW()
        WHERE id = ${row.id as string}
      `;
      fixed++;
      continue;
    }

    if (
      mcqCorrect !== Number(row.mcq_correct ?? 0) ||
      mcqTotal !== Number(row.mcq_total ?? 0) ||
      scorePercent !== stored
    ) {
      await sql`
        UPDATE course_progress
        SET mcq_correct = ${mcqCorrect},
            mcq_total = ${mcqTotal},
            score_percent = ${shouldStore ? scorePercent : null},
            updated_at = NOW()
        WHERE id = ${row.id as string}
      `;
      fixed++;
    }
  }

  return cleared.length + fixed;
}

/** Fix rows where acknowledgement was saved but status was not marked completed. */
export async function reconcilePassedProgressStatus(sql: Sql): Promise<number> {
  const rows = await sql`
    UPDATE course_progress
    SET status = 'completed',
        completed_at = COALESCE(completed_at, last_accessed_at, updated_at, NOW()),
        last_accessed_at = COALESCE(last_accessed_at, updated_at, NOW()),
        updated_at = NOW()
    WHERE score_percent IS NOT NULL
      AND score_percent >= ${PASS_THRESHOLD_PERCENT}
      AND status IN ('not_started', 'in_progress')
      AND acknowledgement IS NOT NULL
      AND (acknowledgement->>'accepted')::boolean IS TRUE
    RETURNING id
  `;

  await sql`
    UPDATE course_progress
    SET completed_at = COALESCE(completed_at, last_accessed_at, updated_at, NOW()),
        last_accessed_at = COALESCE(last_accessed_at, updated_at, NOW())
    WHERE score_percent IS NOT NULL
      AND status = 'completed'
      AND (completed_at IS NULL OR last_accessed_at IS NULL)
  `;

  return rows.length;
}

function parseMcqAnswers(raw: unknown): Record<string, boolean> {
  // jsonb normally arrives parsed, but a driver/config change can hand back the
  // raw text — reading that as an empty map would silently zero a learner's score.
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, boolean>)
        : {};
    } catch {
      return {};
    }
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  return raw as Record<string, boolean>;
}

function mapProgressRow(r: Record<string, unknown>): ProgressRow {
  return {
    user_email: r.user_email as string,
    module_id: r.module_id as string,
    module_title: r.module_title as string,
    batch_id: r.batch_id as string,
    current_slide: Number(r.current_slide),
    total_slides: Number(r.total_slides),
    status: r.status as string,
    warning_count: Number(r.warning_count ?? 0),
    retake_count: Number(r.retake_count ?? 0),
    mcq_correct: Number(r.mcq_correct ?? 0),
    mcq_total: Number(r.mcq_total ?? 0),
    score_percent: r.score_percent != null ? Number(r.score_percent) : null,
    mcq_answers: parseMcqAnswers(r.mcq_answers),
    failed_reason: (r.failed_reason as string) ?? null,
    completed_at: (r.completed_at as string) ?? null,
  };
}

export async function getModuleMcqCount(sql: Sql, moduleId: string): Promise<number> {
  const rows = await sql`
    SELECT COUNT(*)::int AS c FROM course_mcq_questions WHERE module_id = ${moduleId}
  `;
  return Number(rows[0]?.c ?? 0);
}

export async function getProgressRow(
  sql: Sql,
  userEmail: string,
  moduleId: string,
  batchId?: string | null,
): Promise<ProgressRow | null> {
  const rows = await sql`
        SELECT user_email, module_id, module_title, batch_id, current_slide, total_slides,
               status, warning_count, retake_count, mcq_correct, mcq_total, score_percent,
               mcq_answers, failed_reason, completed_at
        FROM course_progress
        WHERE user_email = ${userEmail} AND module_id = ${moduleId}
        ORDER BY
          CASE
            WHEN ${batchId ?? ""}::text <> '' AND batch_id = ${batchId ?? ""} THEN 0
            ELSE 1
          END,
          updated_at DESC NULLS LAST
        LIMIT 1
      `;
  if (rows.length === 0) return null;
  return mapProgressRow(rows[0] as Record<string, unknown>);
}

/** Start or resume training — optional fresh reset + single upsert. */
export async function startTrainingSessionDb(
  sql: Sql,
  params: {
    userEmail: string;
    moduleId: string;
    moduleTitle: string;
    batchId: string;
    totalSlides: number;
    assignedMcqCount?: number;
    freshStart?: boolean;
    currentSlide?: number;
  },
): Promise<ProgressRow> {
  // Access gate resolved batch — never overwrite with users.batch_id (learners
  // can belong to multiple batches; progress is per batch).
  const requestedBatchId = params.batchId.trim();
  if (!requestedBatchId) {
    throw new Error("batchId is required to start training.");
  }

  // Reuse the existing user+module row if the stamp is on another batch
  // (multi-batch mis-attribution). Do not rewrite stored batch_id.
  const existingForModule = await getProgressRow(
    sql,
    params.userEmail,
    params.moduleId,
    requestedBatchId,
  );
  const resolvedBatchId = existingForModule?.batch_id || requestedBatchId;

  // Normalize impossible state: max retakes used but no finalized score.
  await sql`
    UPDATE course_progress
    SET status = 'failed',
        failed_reason = 'Maximum score retakes reached. Please contact your administrator.',
        last_failure_at = NOW(),
        last_failure_reason = 'Maximum score retakes reached.',
        updated_at = NOW()
    WHERE user_email = ${params.userEmail}
      AND module_id = ${params.moduleId}
      AND batch_id = ${resolvedBatchId}
      AND retake_count >= 2
      AND score_percent IS NULL
      AND status = 'in_progress'
      AND completed_at IS NULL
  `;

  if (params.freshStart) {
    const existing = await getProgressRow(
      sql,
      params.userEmail,
      params.moduleId,
      resolvedBatchId,
    );
    if (
      existing?.status === "failed" ||
      existing?.status === "permanently_failed"
    ) {
      throw new Error(
        "This attempt has failed. Submit a review request or contact your administrator.",
      );
    }

    if (
      existing &&
      (existing.status === "not_started" || existing.status === "in_progress")
    ) {
      if (Number(existing.retake_count ?? 0) > 0) {
        await consumeApprovedRetakeDb(sql, params.userEmail, params.moduleId);
      }

      // Never wipe a scored attempt (pass or fail awaiting ack / retake CTA).
      // fresh=1 is for restarting unfinished work, not for discarding results.
      if (existing.score_percent != null) {
        invalidateLearnerProgressSnapshot(params.userEmail, params.moduleId);
      } else {
        await sql`
          UPDATE course_progress
          SET status = 'in_progress',
              current_slide = 0,
              mcq_answers = '{}'::jsonb,
              mcq_correct = 0,
              score_percent = NULL,
              failed_reason = NULL,
              last_failure_reason = NULL,
              completed_at = NULL,
              resume_checkpoint = NULL,
              last_accessed_at = NOW(),
              updated_at = NOW()
          WHERE user_email = ${params.userEmail}
            AND module_id = ${params.moduleId}
            AND batch_id = ${resolvedBatchId}
            AND status IN ('not_started', 'in_progress')
            AND score_percent IS NULL
        `;
        invalidateLearnerProgressSnapshot(params.userEmail, params.moduleId);
      }
    }
  }

  const mcqTotal =
    params.assignedMcqCount && params.assignedMcqCount > 0
      ? params.assignedMcqCount
      : await getModuleMcqCount(sql, params.moduleId);

  const slideValue =
    typeof params.currentSlide === "number" ? params.currentSlide : 0;

  const rows = await sql`
    INSERT INTO course_progress (
      user_email, module_id, module_title, batch_id, current_slide, total_slides,
      status, mcq_total, mcq_correct, mcq_answers
    )
    VALUES (
      ${params.userEmail},
      ${params.moduleId},
      ${params.moduleTitle},
      ${resolvedBatchId},
      ${slideValue},
      ${params.totalSlides},
      'in_progress',
      ${mcqTotal},
      0,
      ${JSON.stringify({})}::jsonb
    )
    ON CONFLICT (user_email, module_id, batch_id) DO UPDATE SET
      module_title = EXCLUDED.module_title,
      total_slides = EXCLUDED.total_slides,
      mcq_total = CASE
        WHEN course_progress.mcq_total > 0 THEN course_progress.mcq_total
        ELSE EXCLUDED.mcq_total
      END,
      current_slide = CASE
        WHEN ${typeof params.currentSlide === "number"} THEN ${slideValue}
        ELSE course_progress.current_slide
      END,
      status = CASE
        WHEN course_progress.status IN ('completed', 'permanently_failed', 'failed')
          THEN course_progress.status
        WHEN course_progress.status = 'not_started' THEN 'in_progress'
        ELSE course_progress.status
      END,
      last_accessed_at = NOW(),
      updated_at = NOW()
    RETURNING user_email, module_id, module_title, batch_id, current_slide, total_slides,
              status, warning_count, retake_count, mcq_correct, mcq_total, score_percent,
              mcq_answers, failed_reason, completed_at
  `;

  return mapProgressRow(rows[0] as Record<string, unknown>);
}

/** Validate MCQ + update progress; zero DB on hot path after progress snapshot is warm. */
export async function validateAndRecordMcqAnswerDb(
  sql: Sql,
  params: {
    userEmail: string;
    moduleId: string;
    moduleTitle: string;
    batchId: string;
    totalSlides: number;
    questionId: string;
    optionId?: string;
    optionIds?: string[];
    assignedMcqCount?: number;
  },
): Promise<{
  found: boolean;
  correct: boolean;
  correctOptionId: string;
  mcqCorrect: number;
  mcqTotal: number;
  alreadyAnswered: boolean;
  attemptLocked?: boolean;
  persisted?: boolean;
}> {
  const picked =
    params.optionIds && params.optionIds.length > 0
      ? params.optionIds
      : params.optionId
        ? [params.optionId]
        : [];

  const correctOptionIdRaw = await getCachedCorrectOptionId(
    sql,
    params.moduleId,
    params.questionId,
    true,
  );

  let correctOptionId = correctOptionIdRaw;
  if (!correctOptionId) {
    const qrows = await sql`
      SELECT correct_option_id
      FROM course_mcq_questions
      WHERE id = ${params.questionId} AND module_id = ${params.moduleId}
      LIMIT 1
    `;
    correctOptionId = String(qrows[0]?.correct_option_id ?? "")
      .trim()
      .toLowerCase() || null;
  }

  if (!correctOptionId) {
    return {
      found: false,
      correct: false,
      correctOptionId: "",
      mcqCorrect: 0,
      mcqTotal: 0,
      alreadyAnswered: false,
      persisted: false,
    };
  }

  const correct = validateMcqSelection(picked, correctOptionId);

  let snapshot = getLearnerProgressSnapshot(params.userEmail, params.moduleId);
  if (!snapshot) {
    const progress = await sql`
      SELECT
        status AS progress_status,
        mcq_correct,
        mcq_total,
        mcq_answers,
        score_percent
      FROM course_progress
      WHERE user_email = ${params.userEmail} AND module_id = ${params.moduleId}
      LIMIT 1
    `;
    if (progress[0]) {
      snapshot = {
        status: String(progress[0].progress_status ?? "in_progress"),
        mcqAnswers: parseMcqAnswers(progress[0].mcq_answers),
        mcqCorrect: Number(progress[0].mcq_correct ?? 0),
        mcqTotal: Number(progress[0].mcq_total ?? 0),
        scorePercent:
          progress[0].score_percent != null
            ? Number(progress[0].score_percent)
            : null,
      };
      setLearnerProgressSnapshot(params.userEmail, params.moduleId, snapshot);
    }
  }

  let progressStatus = snapshot?.status ?? null;
  let mcqCorrectStored = snapshot?.mcqCorrect ?? 0;
  let mcqTotalStored = snapshot?.mcqTotal ?? 0;
  let mcqAnswers = snapshot?.mcqAnswers ?? {};
  const scorePercent = snapshot?.scorePercent ?? null;

  if (!progressStatus) {
    const dbTotal = await getModuleMcqCount(sql, params.moduleId);
    // The answer UPDATE below can only patch an existing row, so the session row
    // has to land first — creating it in the background loses the first answer.
    try {
      await startTrainingSessionDb(sql, {
        userEmail: params.userEmail,
        moduleId: params.moduleId,
        moduleTitle: params.moduleTitle,
        batchId: params.batchId,
        totalSlides: params.totalSlides,
        assignedMcqCount: dbTotal > 0 ? dbTotal : undefined,
      });
    } catch (err) {
      console.error(err);
      invalidateLearnerProgressSnapshot(params.userEmail, params.moduleId);
    }
    progressStatus = "in_progress";
    mcqCorrectStored = 0;
    mcqTotalStored = dbTotal;
    mcqAnswers = {};
    setLearnerProgressSnapshot(params.userEmail, params.moduleId, {
      status: progressStatus,
      mcqAnswers,
      mcqCorrect: mcqCorrectStored,
      mcqTotal: mcqTotalStored,
      scorePercent: null,
    });
  }

  // A stored score means the attempt was finalized: no further answers may change
  // it. A retake clears the score before reopening the quiz.
  if (
    progressStatus === "completed" ||
    progressStatus === "permanently_failed" ||
    progressStatus === "failed" ||
    scorePercent != null
  ) {
    return {
      found: true,
      correct: false,
      correctOptionId,
      mcqCorrect: mcqCorrectStored,
      mcqTotal: mcqTotalStored,
      alreadyAnswered: false,
      attemptLocked: true,
      persisted: false,
    };
  }

  if (Object.prototype.hasOwnProperty.call(mcqAnswers, params.questionId)) {
    return {
      found: true,
      correct: Boolean(mcqAnswers[params.questionId]),
      correctOptionId,
      mcqCorrect: mcqCorrectStored,
      mcqTotal: mcqTotalStored,
      alreadyAnswered: true,
      persisted: true,
    };
  }

  const patch = { [params.questionId]: correct };
  const assignedTotal =
    mcqTotalStored > 0
      ? mcqTotalStored
      : await getModuleMcqCount(sql, params.moduleId);
  const answers = { ...mcqAnswers, ...patch };
  const { mcqCorrect, mcqTotal } = computeScoreFromAnswers(
    answers,
    assignedTotal > 0 ? assignedTotal : Object.keys(answers).length,
  );

  try {
    const updated = await sql`
      UPDATE course_progress
      SET mcq_answers = mcq_answers || ${JSON.stringify(patch)}::jsonb,
          mcq_correct = (
            SELECT COUNT(*)::int
            FROM jsonb_each(mcq_answers || ${JSON.stringify(patch)}::jsonb) AS e(k, v)
            WHERE v = 'true'::jsonb
          ),
          mcq_total = CASE
            WHEN mcq_total > 0 THEN mcq_total
            ELSE ${mcqTotal}
          END,
          status = CASE
            WHEN status = 'not_started' THEN 'in_progress'
            ELSE status
          END,
          last_accessed_at = NOW(),
          updated_at = NOW()
      WHERE user_email = ${params.userEmail}
        AND module_id = ${params.moduleId}
        AND status NOT IN ('failed', 'permanently_failed', 'completed')
        AND score_percent IS NULL
        AND NOT (mcq_answers ? ${params.questionId})
      RETURNING status, mcq_correct, mcq_total, mcq_answers
    `;
    if (!updated[0]) {
      invalidateLearnerProgressSnapshot(params.userEmail, params.moduleId);
      // Re-check: already answered concurrently, or attempt locked. A retry of an
      // answer that did land is reported as recorded, not as a locked attempt.
      const row = await getProgressRow(sql, params.userEmail, params.moduleId);
      if (row && Object.prototype.hasOwnProperty.call(row.mcq_answers, params.questionId)) {
        return {
          found: true,
          correct: Boolean(row.mcq_answers[params.questionId]),
          correctOptionId,
          mcqCorrect: row.mcq_correct,
          mcqTotal: row.mcq_total,
          alreadyAnswered: true,
          persisted: true,
        };
      }
      if (
        row &&
        (row.status === "failed" ||
          row.status === "permanently_failed" ||
          row.status === "completed" ||
          row.score_percent != null)
      ) {
        return {
          found: true,
          correct: false,
          correctOptionId,
          mcqCorrect: row.mcq_correct,
          mcqTotal: row.mcq_total,
          alreadyAnswered: false,
          attemptLocked: true,
          persisted: false,
        };
      }
      // Row still looks live but the UPDATE matched nothing (race). Ask client to retry —
      // do not brand this as a locked attempt.
      return {
        found: true,
        correct: false,
        correctOptionId,
        mcqCorrect: mcqCorrectStored,
        mcqTotal: mcqTotalStored,
        alreadyAnswered: false,
        attemptLocked: false,
        persisted: false,
      };
    }

    const persistedAnswers = parseMcqAnswers(updated[0].mcq_answers);
    const persistedCorrect = Number(updated[0].mcq_correct ?? mcqCorrect);
    const persistedTotal = Number(updated[0].mcq_total ?? mcqTotal);
    setLearnerProgressSnapshot(params.userEmail, params.moduleId, {
      status: String(updated[0].status ?? "in_progress"),
      mcqAnswers: persistedAnswers,
      mcqCorrect: persistedCorrect,
      mcqTotal: persistedTotal,
      scorePercent,
    });

    return {
      found: true,
      correct: Boolean(persistedAnswers[params.questionId]),
      correctOptionId,
      mcqCorrect: persistedCorrect,
      mcqTotal: persistedTotal,
      alreadyAnswered: false,
      persisted: true,
    };
  } catch (err) {
    console.error(err);
    invalidateLearnerProgressSnapshot(params.userEmail, params.moduleId);
    throw err;
  }
}

export async function ensureProgressRow(
  sql: Sql,
  params: {
    userEmail: string;
    moduleId: string;
    moduleTitle: string;
    batchId: string;
    totalSlides: number;
    assignedMcqCount?: number;
  },
): Promise<ProgressRow> {
  const existing = await getProgressRow(sql, params.userEmail, params.moduleId);
  if (existing) {
    if (
      params.assignedMcqCount &&
      params.assignedMcqCount > 0 &&
      !["completed", "failed", "permanently_failed"].includes(existing.status) &&
      Object.keys(existing.mcq_answers).length === 0 &&
      existing.mcq_total !== params.assignedMcqCount
    ) {
      await sql`
        UPDATE course_progress
        SET mcq_total = ${params.assignedMcqCount}, updated_at = NOW()
        WHERE user_email = ${params.userEmail} AND module_id = ${params.moduleId}
      `;
      const updated = await getProgressRow(sql, params.userEmail, params.moduleId);
      if (updated) return updated;
    }
    return existing;
  }

  const mcqTotal =
    params.assignedMcqCount && params.assignedMcqCount > 0
      ? params.assignedMcqCount
      : await getModuleMcqCount(sql, params.moduleId);

  await sql`
    INSERT INTO course_progress (
      user_email, module_id, module_title, batch_id, current_slide, total_slides,
      status, mcq_total, mcq_correct, mcq_answers
    )
    VALUES (
      ${params.userEmail},
      ${params.moduleId},
      ${params.moduleTitle},
      ${params.batchId},
      0,
      ${params.totalSlides},
      'in_progress',
      ${mcqTotal},
      0,
      ${JSON.stringify({})}::jsonb
    )
    ON CONFLICT (user_email, module_id, batch_id) DO NOTHING
  `;

  const row = await getProgressRow(sql, params.userEmail, params.moduleId, params.batchId);
  if (!row) {
    throw new Error("Could not create progress record.");
  }
  return row;
}

export async function saveSlideProgressDb(
  sql: Sql,
  userEmail: string,
  moduleId: string,
  currentSlide: number,
): Promise<void> {
  await sql`
    UPDATE course_progress
    SET current_slide = ${currentSlide}, last_accessed_at = NOW(), updated_at = NOW()
    WHERE user_email = ${userEmail} AND module_id = ${moduleId}
      AND status IN ('not_started', 'in_progress')
  `;
}

const saveExitAllowedCache = new Map<string, { allowed: boolean; expiresAt: number }>();

export async function moduleAllowsSaveExit(
  sql: Sql,
  moduleId: string,
): Promise<boolean> {
  const cached = saveExitAllowedCache.get(moduleId);
  if (cached && Date.now() < cached.expiresAt) return cached.allowed;

  const rows = await sql`
    SELECT allow_save_exit
    FROM course_modules
    WHERE id = ${moduleId}
    LIMIT 1
  `;
  const allowed = Boolean(rows[0]?.allow_save_exit);
  saveExitAllowedCache.set(moduleId, {
    allowed,
    expiresAt: Date.now() + 120_000,
  });
  return allowed;
}

/**
 * Persist Save & Exit / autosave checkpoint. Keeps status in_progress (never fails).
 * Only succeeds when the course module has allow_save_exit = true.
 */
export async function saveResumeCheckpointDb(
  sql: Sql,
  params: {
    userEmail: string;
    moduleId: string;
    moduleTitle: string;
    batchId: string;
    totalSlides: number;
    checkpoint: Omit<CourseResumeCheckpoint, "savedAt"> & { savedAt?: string };
  },
): Promise<{ ok: boolean; checkpoint: CourseResumeCheckpoint | null; message?: string }> {
  const allowed = await moduleAllowsSaveExit(sql, params.moduleId);
  if (!allowed) {
    return {
      ok: false,
      checkpoint: null,
      message: "Save & Exit is not enabled for this course.",
    };
  }

  const checkpoint = buildCourseResumeCheckpoint(params.checkpoint);
  const linearSlide = Math.max(
    1,
    checkpoint.phase === "quiz"
      ? params.totalSlides
      : checkpoint.contentStepIndex + 1,
  );

  // Reuse any existing user+module progress row so autosave never spawns a
  // duplicate row under a second batch_id for multi-batch learners.
  const requestedBatchId = params.batchId?.trim() || "";
  if (!requestedBatchId) {
    return {
      ok: false,
      checkpoint: null,
      message: "Progress could not be saved without a batch context.",
    };
  }
  const existingForModule = await getProgressRow(
    sql,
    params.userEmail,
    params.moduleId,
    requestedBatchId,
  );
  const resolvedBatchId = existingForModule?.batch_id || requestedBatchId;

  const rows = await sql`
    INSERT INTO course_progress (
      user_email, module_id, module_title, batch_id, current_slide, total_slides,
      status, resume_checkpoint, last_accessed_at
    )
    VALUES (
      ${params.userEmail},
      ${params.moduleId},
      ${params.moduleTitle},
      ${resolvedBatchId},
      ${linearSlide},
      ${params.totalSlides},
      'in_progress',
      ${JSON.stringify(checkpoint)}::jsonb,
      NOW()
    )
    ON CONFLICT (user_email, module_id, batch_id) DO UPDATE SET
      module_title = EXCLUDED.module_title,
      total_slides = EXCLUDED.total_slides,
      current_slide = EXCLUDED.current_slide,
      resume_checkpoint = EXCLUDED.resume_checkpoint,
      status = CASE
        WHEN course_progress.status IN ('completed', 'permanently_failed', 'failed')
          THEN course_progress.status
        ELSE 'in_progress'
      END,
      last_accessed_at = NOW(),
      updated_at = NOW()
    WHERE course_progress.status IN ('not_started', 'in_progress')
    RETURNING resume_checkpoint
  `;

  if (rows.length === 0) {
    return {
      ok: false,
      checkpoint: null,
      message: "Progress could not be saved for this attempt.",
    };
  }

  invalidateLearnerProgressSnapshot(params.userEmail, params.moduleId);
  return {
    ok: true,
    checkpoint: parseCourseResumeCheckpoint(rows[0].resume_checkpoint) ?? checkpoint,
  };
}

export async function recordMcqAnswerDb(
  sql: Sql,
  params: {
    userEmail: string;
    moduleId: string;
    moduleTitle: string;
    batchId: string;
    totalSlides: number;
    questionId: string;
    wasCorrect: boolean;
  },
): Promise<{ mcqCorrect: number; mcqTotal: number; alreadyAnswered?: boolean }> {
  await ensureProgressRow(sql, {
    userEmail: params.userEmail,
    moduleId: params.moduleId,
    moduleTitle: params.moduleTitle,
    batchId: params.batchId,
    totalSlides: params.totalSlides,
  });

  const row = await getProgressRow(sql, params.userEmail, params.moduleId);
  if (!row) throw new Error("Progress not found.");

  if (
    row.status === "completed" ||
    row.status === "permanently_failed" ||
    row.status === "failed"
  ) {
    return { mcqCorrect: row.mcq_correct, mcqTotal: row.mcq_total };
  }

  if (Object.prototype.hasOwnProperty.call(row.mcq_answers, params.questionId)) {
    return {
      mcqCorrect: row.mcq_correct,
      mcqTotal: row.mcq_total,
      alreadyAnswered: true,
    };
  }

  const answers = { ...row.mcq_answers, [params.questionId]: params.wasCorrect };
  const assignedTotal =
    row.mcq_total > 0 ? row.mcq_total : await getModuleMcqCount(sql, params.moduleId);
  const { mcqCorrect, mcqTotal } = computeScoreFromAnswers(answers, assignedTotal);

  const updated = await sql`
    UPDATE course_progress
    SET mcq_answers = ${JSON.stringify(answers)}::jsonb,
        mcq_correct = ${mcqCorrect},
        mcq_total = ${mcqTotal},
        status = CASE
          WHEN status = 'not_started' THEN 'in_progress'
          ELSE status
        END,
        last_accessed_at = NOW(),
        updated_at = NOW()
    WHERE user_email = ${params.userEmail}
      AND module_id = ${params.moduleId}
      AND status NOT IN ('failed', 'permanently_failed', 'completed')
    RETURNING mcq_correct, mcq_total
  `;

  if (!updated[0]) {
    return { mcqCorrect: row.mcq_correct, mcqTotal: row.mcq_total };
  }

  return { mcqCorrect, mcqTotal };
}

export async function finalizeAssessmentDb(
  sql: Sql,
  userEmail: string,
  moduleId: string,
): Promise<{
  scorePercent: number;
  passed: boolean;
  canRetake: boolean;
  mcqCorrect: number;
  mcqTotal: number;
}> {
  const row = await getProgressRow(sql, userEmail, moduleId);
  if (!row) {
    return { scorePercent: 0, passed: false, canRetake: true, mcqCorrect: 0, mcqTotal: 0 };
  }

  if (
    row.status === "completed" ||
    row.status === "permanently_failed" ||
    row.status === "failed"
  ) {
    throw new Error("Assessment cannot be finalized in its current state.");
  }

  // Finalizing is idempotent. Once a score is stored the attempt is closed until a
  // retake clears it, so a repeat call (retry, second tab, replayed request) returns
  // the recorded result instead of re-scoring against answers submitted afterwards.
  if (row.score_percent != null) {
    const storedScore = Number(row.score_percent);
    const storedPassed = isPassingScore(storedScore);
    return {
      scorePercent: storedScore,
      passed: storedPassed,
      canRetake: !storedPassed && Number(row.retake_count ?? 0) < 2,
      mcqCorrect: row.mcq_correct,
      mcqTotal: row.mcq_total,
    };
  }

  const answerCount = countMcqAnswers(row.mcq_answers);
  if (row.mcq_total > 0 && answerCount < row.mcq_total) {
    throw new Error(
      `Cannot finalize: answered ${answerCount} of ${row.mcq_total} questions.`,
    );
  }

  const { mcqCorrect, mcqTotal, scorePercent } = computeScoreFromAnswers(
    row.mcq_answers,
    row.mcq_total,
  );
  const passed = isPassingScore(scorePercent) && answerCount > 0;
  const retakeCount = Number(row.retake_count ?? 0);
  const canRetake = !passed && retakeCount < 2;

  // Pass/fail score is saved here; status stays in_progress until acknowledgement (and feedback if required).
  const status = "in_progress";
  const failedReason = passed
    ? null
    : answerCount > 0
      ? `Score ${scorePercent}% is below the passing threshold (${PASS_THRESHOLD_PERCENT}%).`
      : null;
  const persistScorePercent = answerCount > 0 ? scorePercent : null;

  if (passed) {
    await sql`
      UPDATE course_progress
      SET status = ${status},
          score_percent = ${persistScorePercent},
          mcq_correct = ${mcqCorrect},
          mcq_total = ${mcqTotal},
          failed_reason = NULL,
          last_failure_reason = NULL,
          completed_at = NULL,
          last_accessed_at = NOW(),
          updated_at = NOW()
      WHERE user_email = ${userEmail} AND module_id = ${moduleId}
    `;
  } else {
    await sql`
      UPDATE course_progress
      SET status = ${status},
          score_percent = ${persistScorePercent},
          mcq_correct = ${mcqCorrect},
          mcq_total = ${mcqTotal},
          failed_reason = ${failedReason},
          last_failure_at = NOW(),
          last_failure_reason = ${failedReason},
          completed_at = NULL,
          last_accessed_at = NOW(),
          updated_at = NOW()
      WHERE user_email = ${userEmail} AND module_id = ${moduleId}
    `;
  }

  invalidateLearnerProgressSnapshot(userEmail, moduleId);
  return { scorePercent, passed, canRetake, mcqCorrect, mcqTotal };
}

/** Persist training acknowledgement attestation for admin monitoring. */
export async function saveAcknowledgementDb(
  sql: Sql,
  params: {
    userEmail: string;
    moduleId: string;
    moduleTitle: string;
    signatureName: string;
    digitalSignature: string;
  },
): Promise<{ completed: boolean; feedbackRequired: boolean }> {
  const moduleRows = await sql`
    SELECT feedback_required FROM course_modules WHERE id = ${params.moduleId} LIMIT 1
  `;
  const feedbackRequired = Boolean(moduleRows[0]?.feedback_required);

  const row = await getProgressRow(sql, params.userEmail, params.moduleId);
  if (!row) {
    throw new Error("Progress not found for acknowledgement.");
  }
  if (row.status === "failed" || row.status === "permanently_failed") {
    throw new Error("Cannot acknowledge a failed attempt.");
  }

  const scorePercent = row.score_percent;
  const passed =
    scorePercent != null && isPassingScore(Number(scorePercent));

  const ack = {
    userId: params.userEmail,
    userName: params.signatureName,
    signerEmail: params.userEmail,
    assessmentId: params.moduleId,
    assessmentName: params.moduleTitle,
    accepted: true,
    timestamp: Date.now(),
    digitalSignature: params.digitalSignature,
  };

  const ackJson = JSON.stringify(ack);

  // Never trust the client: complete only when score already passes AND feedback is not required.
  if (!feedbackRequired && passed) {
    await sql`
      UPDATE course_progress
      SET acknowledgement = ${ackJson}::jsonb,
          status = 'completed',
          completed_at = COALESCE(completed_at, NOW()),
          last_accessed_at = NOW(),
          updated_at = NOW()
      WHERE user_email = ${params.userEmail} AND module_id = ${params.moduleId}
        AND score_percent IS NOT NULL
        AND score_percent >= ${PASS_THRESHOLD_PERCENT}
        AND status NOT IN ('failed', 'permanently_failed')
    `;
    invalidateLearnerProgressSnapshot(params.userEmail, params.moduleId);
    return { completed: true, feedbackRequired };
  }

  await sql`
    UPDATE course_progress
    SET acknowledgement = ${ackJson}::jsonb,
        last_accessed_at = NOW(),
        updated_at = NOW()
    WHERE user_email = ${params.userEmail} AND module_id = ${params.moduleId}
      AND status NOT IN ('failed', 'permanently_failed')
  `;
  invalidateLearnerProgressSnapshot(params.userEmail, params.moduleId);

  if (!passed) {
    throw new Error(
      "Acknowledgement saved, but completion requires a passing score.",
    );
  }

  return { completed: false, feedbackRequired };
}

/** Mark assessment completed after required feedback is submitted (passing score only). */
export async function markAssessmentCompletedDb(
  sql: Sql,
  userEmail: string,
  moduleId: string,
): Promise<boolean> {
  const rows = await sql`
    UPDATE course_progress
    SET status = 'completed',
        completed_at = COALESCE(completed_at, NOW()),
        last_accessed_at = NOW(),
        updated_at = NOW()
    WHERE user_email = ${userEmail}
      AND module_id = ${moduleId}
      AND acknowledgement IS NOT NULL
      AND score_percent IS NOT NULL
      AND score_percent >= ${PASS_THRESHOLD_PERCENT}
    RETURNING 1
  `;
  return rows.length > 0;
}

/** Clear slide + quiz answers so learner must start fresh (no resume). */
export async function resetInProgressAttemptDb(
  sql: Sql,
  userEmail: string,
  moduleId: string,
): Promise<void> {
  await sql`
    UPDATE course_progress
    SET status = 'in_progress',
        current_slide = 0,
        mcq_answers = ${JSON.stringify({})}::jsonb,
        mcq_correct = 0,
        score_percent = NULL,
        failed_reason = NULL,
        completed_at = NULL,
        resume_checkpoint = NULL,
        last_accessed_at = NOW(),
        updated_at = NOW()
    WHERE user_email = ${userEmail}
      AND module_id = ${moduleId}
      AND status = 'in_progress'
      AND score_percent IS NULL
  `;
  invalidateLearnerProgressSnapshot(userEmail, moduleId);
}

export async function startScoreRetakeDb(
  sql: Sql,
  userEmail: string,
  moduleId: string,
): Promise<{ ok: boolean; message?: string }> {
  const row = await getProgressRow(sql, userEmail, moduleId);
  if (!row) {
    return { ok: false, message: "No progress found for this assessment." };
  }

  if (row.status === "completed" || isPassingScore(row.score_percent)) {
    return { ok: false, message: "You passed this assessment and cannot retake it." };
  }

  if (row.status === "permanently_failed") {
    return { ok: false, message: "Maximum retakes reached." };
  }

  // A self-service retake is earned by a recorded failing score. Without one the
  // attempt is either still running or locked by proctoring/abandonment, and only
  // an approved review request may reopen it.
  if (row.score_percent == null) {
    return {
      ok: false,
      message:
        row.status === "failed"
          ? "This attempt is locked. Ask your administrator to approve a retake."
          : "There is no scored attempt to retake yet.",
    };
  }

  if (Number(row.retake_count ?? 0) >= 2) {
    return {
      ok: false,
      message: "Maximum score retakes reached. Please contact your administrator.",
    };
  }

  const mcqTotal = await getModuleMcqCount(sql, moduleId);

  await sql`
    UPDATE course_progress
    SET status = 'in_progress',
        current_slide = 0,
        mcq_answers = ${JSON.stringify({})}::jsonb,
        mcq_correct = 0,
        mcq_total = ${mcqTotal},
        score_percent = NULL,
        failed_reason = NULL,
        completed_at = NULL,
        acknowledgement = NULL,
        resume_checkpoint = NULL,
        retake_count = retake_count + 1,
        last_failure_reason = ${SCORE_QUIZ_RETAKE_MARKER},
        last_accessed_at = NOW(),
        updated_at = NOW()
    WHERE user_email = ${userEmail} AND module_id = ${moduleId}
  `;

  invalidateLearnerProgressSnapshot(userEmail, moduleId);
  return { ok: true };
}

/** Wipe learner attempt data when an assignment is (re)published to batches. */
export async function resetLearnerDataForModuleAssignment(
  sql: Sql,
  moduleId: string,
  batchIds: string[],
): Promise<{ progress: number; reviews: number; feedback: number }> {
  if (batchIds.length === 0) {
    return { progress: 0, reviews: 0, feedback: 0 };
  }

  const progress = await sql`
    DELETE FROM course_progress
    WHERE module_id = ${moduleId}
      AND user_email IN (
        SELECT user_email FROM user_batches WHERE batch_id = ANY(${batchIds})
      )
    RETURNING id
  `;

  const reviews = await sql`
    DELETE FROM course_review_requests
    WHERE module_id = ${moduleId}
      AND username IN (
        SELECT user_email FROM user_batches WHERE batch_id = ANY(${batchIds})
      )
    RETURNING id
  `;

  const feedback = await sql`
    DELETE FROM course_feedback_entries
    WHERE assessment_id = ${moduleId}
      AND user_id IN (
        SELECT user_email FROM user_batches WHERE batch_id = ANY(${batchIds})
      )
    RETURNING id
  `;

  return {
    progress: progress.length,
    reviews: reviews.length,
    feedback: feedback.length,
  };
}

export async function listProgressForUser(sql: Sql, userEmail: string) {
  const rows = await sql`
    SELECT user_email, module_id, module_title, batch_id, current_slide, total_slides,
           status, warning_count, retake_count, mcq_correct, mcq_total, score_percent,
           mcq_answers, failed_reason, completed_at, last_accessed_at, resume_checkpoint
    FROM course_progress
    WHERE user_email = ${userEmail}
    ORDER BY last_accessed_at DESC
  `;
  return rows.map((r) => {
    const mcqCorrect = Number(r.mcq_correct ?? 0);
    const mcqTotal = Number(r.mcq_total ?? 0);
    const storedScorePercent =
      r.score_percent != null ? Number(r.score_percent) : null;
    const answers = parseMcqAnswers(r.mcq_answers);
    const checkpoint = parseCourseResumeCheckpoint(r.resume_checkpoint);
    const displayStatus = normalizeProgressStatus(
      r.status as string,
      storedScorePercent,
      (r.completed_at as string) ?? null,
      {
        lastAccessedAt: (r.last_accessed_at as string) ?? null,
        currentSlide: Number(r.current_slide ?? 0),
        answerCount: countMcqAnswers(answers),
        warningCount: Number(r.warning_count ?? 0),
      },
    );
    return {
      userEmail: r.user_email as string,
      moduleId: r.module_id as string,
      moduleTitle: r.module_title as string,
      batchId: r.batch_id as string,
      currentSlide: Number(r.current_slide),
      totalSlides: Number(r.total_slides),
      status: displayStatus,
      warningCount: Number(r.warning_count),
      retakeCount: Number(r.retake_count),
      mcqCorrect,
      mcqTotal,
      scorePercent: resolveDisplayScorePercent({
        status: displayStatus,
        storedScorePercent,
        mcqCorrect,
        mcqTotal,
        answerCount: countMcqAnswers(answers),
      }),
      failedReason: (r.failed_reason as string) ?? null,
      completedAt: (r.completed_at as string) ?? null,
      resumeCheckpoint: checkpoint,
      mcqAnswers: answers,
    };
  });
}

/** Mark an active attempt as failed when the learner abandons the session. */
export async function failAssessmentAbandonmentDb(
  sql: Sql,
  params: {
    userEmail: string;
    moduleId: string;
    reason?: string;
  },
): Promise<{ ok: boolean; status: string }> {
  const reason = params.reason ?? "Assessment abandoned";
  const rows = await sql`
    SELECT retake_count, status, score_percent
    FROM course_progress
    WHERE user_email = ${params.userEmail} AND module_id = ${params.moduleId}
    LIMIT 1
  `;
  if (rows.length === 0) return { ok: false, status: "not_started" };

  const existingStatus = rows[0].status as string;
  if (
    existingStatus === "completed" ||
    existingStatus === "permanently_failed" ||
    existingStatus === "failed"
  ) {
    return { ok: true, status: existingStatus };
  }

  // The quiz is already scored — the attempt stays 'in_progress' only until the
  // learner signs the acknowledgement. Closing that screen is not abandonment,
  // and failing here would lock out a learner who has already passed.
  if (rows[0].score_percent != null) {
    return { ok: true, status: existingStatus };
  }

  const retakeCount = Number(rows[0].retake_count ?? 0);
  const isPermanent = retakeCount >= 2;
  const newStatus = isPermanent ? "permanently_failed" : "failed";
  const finalReason = isPermanent ? "Maximum retake limit reached" : reason;

  await sql`
    UPDATE course_progress
    SET status = ${newStatus},
        failed_reason = ${finalReason},
        last_failure_at = NOW(),
        last_failure_reason = ${finalReason},
        last_accessed_at = NOW(),
        updated_at = NOW()
    WHERE user_email = ${params.userEmail} AND module_id = ${params.moduleId}
  `;

  invalidateLearnerProgressSnapshot(params.userEmail, params.moduleId);
  return { ok: true, status: newStatus };
}

/**
 * Persist proctor warning events. Server owns count/status:
 * - never decreases warning_count
 * - never clears failed/completed from the client
 * - fails the attempt at >= 3 warnings
 */
export async function syncProctorWarningDb(
  sql: Sql,
  params: {
    userEmail: string;
    moduleId: string;
    reportedWarningCount?: number;
    warningHistory: { reason: string; timestamp: number }[];
    reportedReason?: string | null;
  },
): Promise<{ warningCount: number; status: string }> {
  const reported =
    typeof params.reportedWarningCount === "number" &&
    Number.isFinite(params.reportedWarningCount)
      ? Math.max(0, Math.floor(params.reportedWarningCount))
      : null;
  const reason =
    (params.reportedReason ?? "").trim() ||
    "Proctoring violation limit reached";
  const historyJson = JSON.stringify(
    Array.isArray(params.warningHistory) ? params.warningHistory : [],
  );

  const rows = await sql`
    UPDATE course_progress
    SET warning_count = GREATEST(
          warning_count,
          jsonb_array_length(${historyJson}::jsonb),
          COALESCE(${reported}, 0)
        ),
        warning_history = CASE
          WHEN jsonb_array_length(COALESCE(warning_history, '[]'::jsonb))
            >= jsonb_array_length(${historyJson}::jsonb)
            THEN warning_history
          ELSE ${historyJson}::jsonb
        END,
        status = CASE
          WHEN status IN ('completed', 'permanently_failed', 'failed') THEN status
          -- Scored attempts stay open only for acknowledgement; never fail them
          -- from later proctor noise on the score / ack / feedback screens.
          WHEN score_percent IS NOT NULL THEN status
          WHEN GREATEST(
            warning_count,
            jsonb_array_length(${historyJson}::jsonb),
            COALESCE(${reported}, 0)
          ) >= 3
            THEN 'failed'
          ELSE status
        END,
        failed_reason = CASE
          WHEN status IN ('completed', 'permanently_failed') THEN failed_reason
          WHEN status = 'failed' THEN COALESCE(failed_reason, ${reason})
          WHEN score_percent IS NOT NULL THEN failed_reason
          WHEN GREATEST(
            warning_count,
            jsonb_array_length(${historyJson}::jsonb),
            COALESCE(${reported}, 0)
          ) >= 3
            THEN ${reason}
          ELSE failed_reason
        END,
        last_failure_at = CASE
          WHEN status IN ('completed', 'permanently_failed', 'failed') THEN last_failure_at
          WHEN score_percent IS NOT NULL THEN last_failure_at
          WHEN GREATEST(
            warning_count,
            jsonb_array_length(${historyJson}::jsonb),
            COALESCE(${reported}, 0)
          ) >= 3
            THEN NOW()
          ELSE last_failure_at
        END,
        last_failure_reason = CASE
          WHEN status IN ('completed', 'permanently_failed') THEN last_failure_reason
          WHEN status = 'failed' THEN COALESCE(last_failure_reason, ${reason})
          WHEN score_percent IS NOT NULL THEN last_failure_reason
          WHEN GREATEST(
            warning_count,
            jsonb_array_length(${historyJson}::jsonb),
            COALESCE(${reported}, 0)
          ) >= 3
            THEN ${reason}
          ELSE last_failure_reason
        END,
        last_accessed_at = NOW(),
        updated_at = NOW()
    WHERE user_email = ${params.userEmail} AND module_id = ${params.moduleId}
    RETURNING warning_count, status
  `;

  if (!rows[0]) {
    return { warningCount: reported ?? 0, status: "not_started" };
  }

  const nextStatus = String(rows[0].status ?? "in_progress");
  if (nextStatus === "failed" || nextStatus === "permanently_failed") {
    invalidateLearnerProgressSnapshot(params.userEmail, params.moduleId);
  }

  return {
    warningCount: Number(rows[0].warning_count ?? 0),
    status: nextStatus,
  };
}

export async function listProgressForBatch(sql: Sql, batchId: string) {
  const rows = await sql`
    SELECT user_email, module_id, module_title, batch_id, current_slide, total_slides,
           status, warning_count, retake_count, mcq_correct, mcq_total, score_percent,
           failed_reason, completed_at
    FROM course_progress p
    WHERE COALESCE(
        CASE
          WHEN EXISTS (
            SELECT 1 FROM course_module_batches cmb
            WHERE cmb.module_id = p.module_id AND cmb.batch_id = p.batch_id
          ) THEN p.batch_id
        END,
        (
          SELECT ub.batch_id
          FROM user_batches ub
          INNER JOIN course_module_batches cmb
            ON cmb.batch_id = ub.batch_id AND cmb.module_id = p.module_id
          WHERE LOWER(ub.user_email) = LOWER(p.user_email)
          ORDER BY ub.created_at ASC
          LIMIT 1
        ),
        p.batch_id
      ) = ${batchId}
    ORDER BY module_title, user_email
  `;
  return rows.map((r) => ({
    userEmail: r.user_email as string,
    moduleId: r.module_id as string,
    moduleTitle: r.module_title as string,
    batchId: r.batch_id as string,
    status: r.status as string,
    retakeCount: Number(r.retake_count),
    mcqCorrect: Number(r.mcq_correct ?? 0),
    mcqTotal: Number(r.mcq_total ?? 0),
    scorePercent: r.score_percent != null ? Number(r.score_percent) : null,
    failedReason: (r.failed_reason as string) ?? null,
    completedAt: (r.completed_at as string) ?? null,
  }));
}

export async function listAllProgressAdmin(sql: Sql) {
  const rows = await sql`
    SELECT user_email, module_id, module_title, batch_id, status, retake_count,
           mcq_correct, mcq_total, score_percent, mcq_answers, failed_reason, completed_at,
           current_slide, warning_count, last_accessed_at
    FROM course_progress
    WHERE score_percent IS NOT NULL OR status IN ('completed', 'failed')
    ORDER BY completed_at DESC NULLS LAST, module_title
  `;
  return rows.map((r) => {
    const mcqCorrect = Number(r.mcq_correct ?? 0);
    const mcqTotal = Number(r.mcq_total ?? 0);
    const storedScorePercent =
      r.score_percent != null ? Number(r.score_percent) : null;
    const answers = parseMcqAnswers(r.mcq_answers);
    const displayStatus = normalizeProgressStatus(
      r.status as string,
      storedScorePercent,
      (r.completed_at as string) ?? null,
      {
        lastAccessedAt: (r.last_accessed_at as string) ?? null,
        currentSlide: Number(r.current_slide ?? 0),
        answerCount: countMcqAnswers(answers),
        warningCount: Number(r.warning_count ?? 0),
      },
    );
    return {
      userEmail: r.user_email as string,
      moduleId: r.module_id as string,
      moduleTitle: r.module_title as string,
      batchId: r.batch_id as string,
      status: displayStatus,
      retakeCount: Number(r.retake_count),
      mcqCorrect,
      mcqTotal,
      scorePercent: resolveDisplayScorePercent({
        status: displayStatus,
        storedScorePercent,
        mcqCorrect,
        mcqTotal,
        answerCount: countMcqAnswers(parseMcqAnswers(r.mcq_answers)),
      }),
      failedReason: (r.failed_reason as string) ?? null,
      completedAt: (r.completed_at as string) ?? null,
    };
  });
}

