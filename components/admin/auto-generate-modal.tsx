'use client'

import { useMemo, useState } from 'react'
import {
  AlertTriangle,
  BadgeCheck,
  BookOpen,
  CheckCircle2,
  CircleX,
  FileSearch,
  Globe,
  KeyRound,
  Lightbulb,
  LoaderCircle,
  PenLine,
  RefreshCcw,
  Rocket,
  Wand2,
  X,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { createClient } from '@/lib/supabase/client'
import { sanitizeHtml } from '@/lib/sanitize'
import { formatPassageTopics } from '@/lib/types'
import type { PassageTopic } from '@/lib/types'

const supabase = createClient()

type GeneratedQuestion = {
  question_number: number
  question_text: string | null
  options: string[] | null
  accepted_answers: string[]
  evidence_quote?: string | null
  explanation?: string | null
}

type GeneratedGroup = {
  instruction: string
  question_category: string
  input_type: 'combo_box' | 'check_box' | 'text_box'
  shared_content: string | null
  shared_options: string[] | null
  questions: GeneratedQuestion[]
}

type GeneratedTest = {
  passageTitle?: string
  suggested_topics?: string[]
  passage_html?: string
  question_groups?: GeneratedGroup[]
}

type QAIssue = {
  question_number: number | null
  severity: 'critical' | 'warning'
  reason: string
  suggested_fix: string
}

type QAReport = {
  overall_status: 'PASS' | 'FAIL'
  word_count: number
  estimated_c1_c2_percent: string
  issues: QAIssue[]
}

type Step = 1 | 2 | 3 | 4

const STEP_LABELS: Record<Step, string> = {
  1: 'Fetching URL / Researching Topic…',
  2: 'Writing IELTS Passage & Questions…',
  3: 'Running AI Quality Assurance (QA) Audit…',
  4: 'Ready for Review & Publish',
}

const QUESTION_TYPES = [
  'True/False/Not Given',
  'Yes/No/Not Given',
  'Multiple Choice',
  'Matching Headings',
  'Matching Information',
  'Summary Completion',
  'Sentence Completion',
  'Short Answer Questions',
] as const

const MAX_TYPES = 3

function countWords(html: string): number {
  const text = html.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ')
  return text.split(/\s+/).filter(Boolean).length
}

export function AutoGenerateModal({
  open,
  onClose,
  onSaved,
  onLoadIntoForm,
}: {
  open: boolean
  onClose: () => void
  onSaved: (passageId: string) => void
  onLoadIntoForm: (passageId: string) => void
}) {
  const [mode, setMode] = useState<'url' | 'topic'>('topic')
  const [url, setUrl] = useState('')
  const [topic, setTopic] = useState('')
  const [passageLevel, setPassageLevel] = useState<1 | 2 | 3>(1)
  const [questionCount, setQuestionCount] = useState(13)
  const [questionTypes, setQuestionTypes] = useState<string[]>([])

  const [running, setRunning] = useState(false)
  const [currentStep, setCurrentStep] = useState<Step | null>(null)
  const [error, setError] = useState<string | null>(null)

  const [sourceText, setSourceText] = useState('')
  const [generated, setGenerated] = useState<GeneratedTest | null>(null)
  const [qaReport, setQaReport] = useState<QAReport | null>(null)
  const [reviewTab, setReviewTab] = useState<'passage' | 'questions' | 'qa'>('passage')

  const [publishing, setPublishing] = useState(false)
  const [fixing, setFixing] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)

  const generatedWordCount = useMemo(
    () => (generated?.passage_html ? countWords(generated.passage_html) : 0),
    [generated?.passage_html],
  )
  const totalQuestions = useMemo(
    () =>
      (generated?.question_groups ?? []).reduce((sum, g) => sum + (g.questions?.length ?? 0), 0),
    [generated],
  )
  const criticalCount = qaReport?.issues.filter((i) => i.severity === 'critical').length ?? 0
  const canPublish = qaReport?.overall_status === 'PASS'

  if (!open) return null

  const resetAll = () => {
    setMode('topic')
    setUrl('')
    setTopic('')
    setPassageLevel(1)
    setQuestionCount(13)
    setQuestionTypes([])
    setRunning(false)
    setCurrentStep(null)
    setError(null)
    setSourceText('')
    setGenerated(null)
    setQaReport(null)
    setReviewTab('passage')
    setPublishing(false)
    setFixing(false)
    setNotice(null)
  }

  const handleClose = () => {
    resetAll()
    onClose()
  }

  const toggleType = (type: string) => {
    setQuestionTypes((current) => {
      if (current.includes(type)) return current.filter((t) => t !== type)
      if (current.length >= MAX_TYPES) return current
      return [...current, type]
    })
  }

  const handleLevelChange = (level: 1 | 2 | 3) => {
    setPassageLevel(level)
    setQuestionCount(level === 3 ? 14 : 13)
  }

  const callApi = async (endpoint: string, payload: Record<string, unknown>) => {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
    const data = await res.json()
    if (!res.ok) {
      throw new Error(data.error || `Request to ${endpoint} failed.`)
    }
    return data
  }

  const runPipeline = async () => {
    setError(null)
    setNotice(null)

    if (mode === 'url' && !url.trim()) {
      setError('Please paste an article URL first.')
      return
    }
    if (mode === 'topic' && topic.trim().length < 3) {
      setError('Please enter a topic or keyword first.')
      return
    }
    if (!questionTypes.length) {
      setError('Select at least 1 question type.')
      return
    }

    setRunning(true)
    try {
      // Step 1: Research
      setCurrentStep(1)
      const researchData = await callApi('/api/ielts/research', {
        mode,
        url: mode === 'url' ? url.trim() : undefined,
        topic: mode === 'topic' ? topic.trim() : undefined,
      })
      setSourceText(researchData.source_text as string)

      // Step 2: Generate
      setCurrentStep(2)
      const generateData = await callApi('/api/ielts/generate', {
        sourceText: researchData.source_text,
        passageLevel,
        questionCount,
        questionTypes,
      })
      setGenerated(generateData.result as GeneratedTest)

      // Step 3: Audit
      setCurrentStep(3)
      const auditData = await callApi('/api/ielts/audit', {
        passageHtml: (generateData.result as GeneratedTest).passage_html,
        questionGroups: (generateData.result as GeneratedTest).question_groups,
        passageLevel,
      })
      setQaReport(auditData.result as QAReport)

      // Step 4: Done
      setCurrentStep(4)
      setReviewTab('passage')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Something went wrong in the pipeline.')
      setCurrentStep(null)
    } finally {
      setRunning(false)
    }
  }

  const handleAutoFix = async () => {
    if (!generated || !qaReport) return
    setFixing(true)
    setError(null)
    setNotice(null)
    try {
      setCurrentStep(2)
      const fixData = await callApi('/api/ielts/generate', {
        sourceText,
        passageLevel,
        questionCount,
        questionTypes,
        fixIssues: qaReport.issues,
        existingTest: generated,
      })
      const fixed = fixData.result as GeneratedTest
      setGenerated(fixed)

      setCurrentStep(3)
      const auditData = await callApi('/api/ielts/audit', {
        passageHtml: fixed.passage_html,
        questionGroups: fixed.question_groups,
        passageLevel,
      })
      setQaReport(auditData.result as QAReport)
      setCurrentStep(4)
      setNotice('AI fixed the reported issues and re-ran the audit. Review the new result below.')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Auto-fix failed.')
      setCurrentStep(4)
    } finally {
      setFixing(false)
      setRunning(false)
    }
  }

  const insertGeneratedTest = async (): Promise<string | null> => {
    if (!generated) return null
    const rawTitle = (generated.passageTitle ?? '').trim()
      const title =
        rawTitle ||
        (mode === 'topic' ? topic.trim() : url.trim().replace(/^https?:\/\/(www\.)?/, '').slice(0, 80)) ||
        `Passage ${passageLevel}`

      const topics = (generated.suggested_topics ?? []).filter(Boolean) as PassageTopic[]
      const groups = (generated.question_groups ?? []).filter((g) => (g.questions?.length ?? 0) > 0)
      const totalInserted = groups.reduce((sum, g) => sum + g.questions.length, 0)

      const basePayload = {
        title,
        content: sanitizeHtml(generated.passage_html ?? ''),
        passage_part: passageLevel,
        is_test_only: false,
        time_limit: 20,
      }
      const fullPayload = { ...basePayload, topic: formatPassageTopics(topics) }

      let insertRes = await supabase
        .from('passages')
        .insert({ ...fullPayload, question_count: 0 })
        .select('id')
        .single()

      let topicMissing = false
      if (insertRes.error && insertRes.error.message?.toLowerCase().includes('topic')) {
        topicMissing = true
        insertRes = await supabase
          .from('passages')
          .insert({ ...basePayload, question_count: 0 })
          .select('id')
          .single()
      }

      if (insertRes.error || !insertRes.data) {
        setError('Could not save the passage to the database. Check your admin permissions.')
        return
      }
      const passageId = insertRes.data.id as string

      for (let gi = 0; gi < groups.length; gi++) {
        const group = groups[gi]
        const { data: groupData, error: groupError } = await supabase
          .from('question_groups')
          .insert({
            passage_id: passageId,
            group_order: gi + 1,
            instruction: sanitizeHtml(group.instruction ?? ''),
            question_category: group.question_category,
            input_type: group.input_type,
            shared_content: group.shared_content ? sanitizeHtml(group.shared_content) : null,
            shared_options: group.shared_options ?? null,
          })
          .select('id')
          .single()

        if (groupError || !groupData) {
          setError(`Failed to save question group ${gi + 1}.`)
          return
        }

        const questionRows = group.questions.map((q) => {
          const explanationParts: string[] = []
          if (q.evidence_quote) explanationParts.push(`<strong>Evidence:</strong> ${q.evidence_quote}`)
          if (q.explanation) explanationParts.push(q.explanation)
          return {
            passage_id: passageId,
            group_id: groupData.id,
            question_number: q.question_number,
            question_text: q.question_text ? sanitizeHtml(q.question_text) : null,
            options: q.options ?? null,
            accepted_answers: Array.isArray(q.accepted_answers) ? q.accepted_answers : [],
            explanation: explanationParts.length ? sanitizeHtml(explanationParts.join('<br>')) : null,
          }
        })

        if (questionRows.length) {
          const { error: qError } = await supabase.from('questions').insert(questionRows)
          if (qError) {
            setError(`Failed to save questions for group ${gi + 1}.`)
            return
          }
        }
      }

      await supabase.from('passages').update({ question_count: totalInserted }).eq('id', passageId)
      return passageId
    } catch {
      setError('A database error occurred while saving the test.')
      return null
    }
  }

  const handlePublish = async () => {
    if (!generated || !canPublish) return
    setPublishing(true)
    setError(null)
    const passageId = await insertGeneratedTest()
    setPublishing(false)
    if (passageId) {
      resetAll()
      onSaved(passageId)
    }
  }

  const handleLoadIntoForm = async () => {
    if (!generated) return
    setPublishing(true)
    setError(null)
    const passageId = await insertGeneratedTest()
    setPublishing(false)
    if (passageId) {
      resetAll()
      onClose()
      onLoadIntoForm(passageId)
    }
  }

  const renderStepIndicator = () => {
    const steps: Step[] = [1, 2, 3, 4]
    const activeStep = currentStep
    const finished = currentStep === 4
    return (
      <ol className="grid gap-2 sm:grid-cols-4">
        {steps.map((step) => {
          const isActive = activeStep === step && !finished
          const isDone = (activeStep !== null && activeStep > step) || finished
          return (
            <li
              key={step}
              className={`flex items-center gap-2 rounded-lg border px-3 py-2 text-xs font-medium transition ${
                isDone
                  ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                  : isActive
                    ? 'border-sky-300 bg-sky-50 text-sky-800'
                    : 'border-slate-200 bg-slate-50 text-slate-500'
              }`}
            >
              {isDone ? (
                <CheckCircle2 className="size-4 shrink-0 text-emerald-600" />
              ) : isActive ? (
                <LoaderCircle className="size-4 shrink-0 animate-spin text-sky-600" />
              ) : (
                <span className="flex size-4 shrink-0 items-center justify-center rounded-full border border-current text-[10px] font-bold">
                  {step}
                </span>
              )}
              <span className="min-w-0">{STEP_LABELS[step]}</span>
            </li>
          )
        })}
      </ol>
    )
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4 backdrop-blur-sm"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) handleClose()
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="auto-gen-title"
        className="flex max-h-[92vh] w-full max-w-5xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl"
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-100 px-5 py-4">
          <div className="flex items-center gap-3">
            <span className="flex size-9 items-center justify-center rounded-lg bg-gradient-to-br from-emerald-500 to-teal-600 text-white shadow-xs">
              <Wand2 className="size-5" />
            </span>
            <div>
              <h2 id="auto-gen-title" className="text-lg font-bold text-slate-900">
                Auto-Generate IELTS Reading Test
              </h2>
              <p className="text-xs text-slate-500">
                Research a source, generate the passage &amp; questions, then run an automated examiner QA audit
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={handleClose}
            className="rounded-md p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
            aria-label="Close"
          >
            <X className="size-5" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 space-y-5 overflow-y-auto bg-slate-50/60 p-5">
          {/* ============ CONFIGURATION ============ */}
          {!generated && (
            <>
              {/* Source input */}
              <section className="space-y-3 rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
                <div className="flex items-center gap-2.5">
                  <span className="flex size-7 items-center justify-center rounded-lg bg-sky-100 text-xs font-bold text-sky-700">
                    1
                  </span>
                  <h3 className="text-sm font-bold text-slate-900">Source</h3>
                </div>

                <div className="inline-flex rounded-lg border border-slate-200 bg-slate-100 p-1">
                  <button
                    type="button"
                    onClick={() => setMode('url')}
                    aria-pressed={mode === 'url'}
                    className={`inline-flex items-center gap-1.5 rounded-md px-3.5 py-1.5 text-xs font-semibold transition ${
                      mode === 'url' ? 'bg-white text-sky-700 shadow-sm' : 'text-slate-500 hover:text-slate-700'
                    }`}
                  >
                    <Globe className="size-3.5" /> From URL
                  </button>
                  <button
                    type="button"
                    onClick={() => setMode('topic')}
                    aria-pressed={mode === 'topic'}
                    className={`inline-flex items-center gap-1.5 rounded-md px-3.5 py-1.5 text-xs font-semibold transition ${
                      mode === 'topic' ? 'bg-white text-sky-700 shadow-sm' : 'text-slate-500 hover:text-slate-700'
                    }`}
                  >
                    <FileSearch className="size-3.5" /> From Topic
                  </button>
                </div>

                {mode === 'url' ? (
                  <input
                    type="url"
                    value={url}
                    onChange={(e) => setUrl(e.target.value)}
                    placeholder="https://example.com/interesting-article"
                    className="h-10 w-full rounded-lg border border-slate-200 px-3 text-sm outline-none focus:border-sky-400 focus:ring-4 focus:ring-sky-50"
                  />
                ) : (
                  <div className="space-y-1.5">
                    <input
                      type="text"
                      value={topic}
                      onChange={(e) => setTopic(e.target.value)}
                      placeholder="e.g. The history of tea cultivation, Coral reef bleaching…"
                      className="h-10 w-full rounded-lg border border-slate-200 px-3 text-sm outline-none focus:border-sky-400 focus:ring-4 focus:ring-sky-50"
                    />
                    <p className="text-[11px] text-slate-400">
                      The AI will research real, up-to-date factual information on this topic before writing.
                    </p>
                  </div>
                )}
              </section>

              {/* Level + count */}
              <section className="space-y-4 rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
                <div className="flex items-center gap-2.5">
                  <span className="flex size-7 items-center justify-center rounded-lg bg-blue-100 text-xs font-bold text-blue-700">
                    2
                  </span>
                  <h3 className="text-sm font-bold text-slate-900">Passage Level &amp; Questions</h3>
                </div>

                <div className="inline-flex w-full max-w-md rounded-lg border border-slate-200 bg-slate-100 p-1">
                  {([1, 2, 3] as const).map((level) => (
                    <button
                      key={level}
                      type="button"
                      onClick={() => handleLevelChange(level)}
                      aria-pressed={passageLevel === level}
                      className={`flex-1 rounded-md px-3 py-1.5 text-xs font-semibold transition ${
                        passageLevel === level ? 'bg-white text-sky-700 shadow-sm' : 'text-slate-500 hover:text-slate-700'
                      }`}
                    >
                      Passage {level}
                    </button>
                  ))}
                </div>

                <label className="block max-w-[200px] text-xs font-semibold text-slate-600">
                  Number of Questions
                  <input
                    type="number"
                    min={5}
                    max={15}
                    value={questionCount}
                    onChange={(e) =>
                      setQuestionCount(Math.min(15, Math.max(5, Number(e.target.value) || 13)))
                    }
                    className="mt-1.5 h-10 w-full rounded-lg border border-slate-200 px-3 text-sm outline-none focus:border-sky-400 focus:ring-4 focus:ring-sky-50"
                  />
                </label>
              </section>

              {/* Question types */}
              <section className="space-y-3 rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2.5">
                    <span className="flex size-7 items-center justify-center rounded-lg bg-emerald-100 text-xs font-bold text-emerald-700">
                      3
                    </span>
                    <h3 className="text-sm font-bold text-slate-900">Question Types</h3>
                  </div>
                  <span
                    className={`rounded-full px-2.5 py-1 text-[11px] font-semibold ${
                      questionTypes.length >= MAX_TYPES
                        ? 'bg-amber-100 text-amber-800'
                        : 'bg-slate-100 text-slate-600'
                    }`}
                  >
                    Selected {questionTypes.length}/{MAX_TYPES} types
                  </span>
                </div>

                <div className="grid gap-2 sm:grid-cols-2">
                  {QUESTION_TYPES.map((type) => {
                    const checked = questionTypes.includes(type)
                    const disabled = !checked && questionTypes.length >= MAX_TYPES
                    return (
                      <label
                        key={type}
                        className={`flex cursor-pointer items-center gap-2.5 rounded-lg border px-3 py-2.5 text-sm transition ${
                          checked
                            ? 'border-emerald-300 bg-emerald-50 text-emerald-900'
                            : disabled
                              ? 'cursor-not-allowed border-slate-100 bg-slate-50 text-slate-400'
                              : 'border-slate-200 bg-white text-slate-700 hover:border-sky-300 hover:bg-sky-50/50'
                        }`}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={disabled}
                          onChange={() => toggleType(type)}
                          className="size-4 rounded border-slate-300 text-emerald-600 disabled:opacity-40"
                        />
                        <span className="min-w-0">{type}</span>
                      </label>
                    )
                  })}
                </div>
                {questionTypes.length >= MAX_TYPES && (
                  <p className="text-[11px] text-amber-700">
                    Maximum of {MAX_TYPES} question types — uncheck one to choose another.
                  </p>
                )}
              </section>

              {/* Action */}
              <section className="space-y-3 rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
                <Button
                  type="button"
                  onClick={() => void runPipeline()}
                  disabled={running}
                  className="h-11 w-full rounded-lg bg-gradient-to-r from-emerald-600 to-teal-600 text-sm font-semibold text-white hover:from-emerald-700 hover:to-teal-700 disabled:opacity-60"
                >
                  {running ? (
                    <LoaderCircle className="mr-2 size-4 animate-spin" />
                  ) : (
                    <Rocket className="mr-2 size-4" />
                  )}
                  {running ? 'Working…' : 'Research, Generate & Audit Test'}
                </Button>

                {(running || currentStep !== null) && renderStepIndicator()}
              </section>
            </>
          )}

          {/* ============ REVIEW & PUBLISH ============ */}
          {generated && (
            <>
              {/* Summary bar */}
              <section className="flex flex-wrap items-center gap-2 rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
                <span className="mr-1 text-sm font-bold text-slate-900">{generated.passageTitle || 'Generated test'}</span>
                <span className="rounded-full bg-sky-50 px-2.5 py-1 text-[11px] font-semibold text-sky-700">
                  Passage {passageLevel} · {generatedWordCount} words
                </span>
                <span className="rounded-full bg-blue-50 px-2.5 py-1 text-[11px] font-semibold text-blue-700">
                  {totalQuestions} questions
                </span>
                {qaReport && (
                  <span
                    className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-bold ${
                      qaReport.overall_status === 'PASS'
                        ? 'bg-emerald-50 text-emerald-700'
                        : 'bg-rose-50 text-rose-700'
                    }`}
                  >
                    {qaReport.overall_status === 'PASS' ? (
                      <BadgeCheck className="size-3.5" />
                    ) : (
                      <CircleX className="size-3.5" />
                    )}
                    QA: {qaReport.overall_status}
                  </span>
                )}
              </section>

              {/* Tabs */}
              <div className="flex gap-1 rounded-lg border border-slate-200 bg-white p-1">
                {(
                  [
                    { id: 'passage', label: 'Passage', icon: BookOpen },
                    { id: 'questions', label: `Questions (${totalQuestions})`, icon: KeyRound },
                    { id: 'qa', label: 'QA Audit', icon: FileSearch },
                  ] as const
                ).map(({ id, label, icon: Icon }) => (
                  <button
                    key={id}
                    type="button"
                    role="tab"
                    aria-selected={reviewTab === id}
                    onClick={() => setReviewTab(id)}
                    className={`inline-flex flex-1 items-center justify-center gap-1.5 rounded-md px-3 py-2 text-xs font-semibold transition ${
                      reviewTab === id ? 'bg-sky-600 text-white shadow-sm' : 'text-slate-600 hover:bg-slate-50'
                    }`}
                  >
                    <Icon className="size-3.5" /> {label}
                  </button>
                ))}
              </div>

              {reviewTab === 'passage' && (
                <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
                  <div
                    className="passage-preview space-y-3 text-[15px] leading-relaxed text-slate-800"
                    dangerouslySetInnerHTML={{ __html: sanitizeHtml(generated.passage_html ?? '') }}
                  />
                </section>
              )}

              {reviewTab === 'questions' && (
                <section className="space-y-3">
                  {(generated.question_groups ?? []).map((group, gi) => (
                    <div key={gi} className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
                      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                        <span className="rounded bg-sky-50 px-2 py-0.5 text-[11px] font-bold text-sky-700">
                          {group.question_category}
                        </span>
                        <span className="text-[11px] text-slate-500">
                          {group.input_type} · {group.questions.length} questions
                        </span>
                      </div>
                      <div
                        className="rich-content mb-3 text-xs text-slate-600"
                        dangerouslySetInnerHTML={{ __html: sanitizeHtml(group.instruction ?? '') }}
                      />
                      {group.shared_content && (
                        <div
                          className="rich-content mb-3 rounded-lg bg-slate-50 p-3 text-sm text-slate-800"
                          dangerouslySetInnerHTML={{ __html: sanitizeHtml(group.shared_content) }}
                        />
                      )}
                      {group.shared_options && (
                        <ul className="mb-3 space-y-0.5 rounded-lg bg-slate-50 p-3 text-xs text-slate-700">
                          {group.shared_options.map((opt, oi) => (
                            <li key={oi} className="font-semibold">
                              {opt}
                            </li>
                          ))}
                        </ul>
                      )}
                      <ul className="space-y-2">
                        {group.questions.map((q) => (
                          <li key={q.question_number} className="flex items-start gap-2 text-sm">
                            <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-slate-100 text-[11px] font-bold text-slate-700">
                              {q.question_number}
                            </span>
                            <div className="min-w-0 flex-1">
                              {q.question_text && (
                                <div
                                  className="question-rich-content text-slate-800"
                                  dangerouslySetInnerHTML={{ __html: sanitizeHtml(q.question_text) }}
                                />
                              )}
                              {q.options && (
                                <ul className="mt-1 space-y-0.5 text-xs text-slate-600">
                                  {q.options.map((opt, oi) => (
                                    <li key={oi}>{opt}</li>
                                  ))}
                                </ul>
                              )}
                              <p className="mt-0.5 text-xs font-semibold text-emerald-700">
                                Answer: {q.accepted_answers.join(' / ')}
                              </p>
                              {q.evidence_quote && (
                                <p className="mt-0.5 border-l-2 border-sky-200 pl-2 text-xs italic text-slate-500">
                                  “{q.evidence_quote}”
                                </p>
                              )}
                              {q.explanation && (
                                <p className="mt-0.5 text-xs text-slate-500">{q.explanation}</p>
                              )}
                            </div>
                          </li>
                        ))}
                      </ul>
                    </div>
                  ))}
                </section>
              )}

              {reviewTab === 'qa' && qaReport && (
                <section className="space-y-3">
                  <div className="grid gap-3 sm:grid-cols-3">
                    <div className="rounded-xl border border-slate-200 bg-white p-4 text-center shadow-sm">
                      <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">Overall status</p>
                      <p
                        className={`mt-1 text-lg font-bold ${
                          qaReport.overall_status === 'PASS' ? 'text-emerald-600' : 'text-rose-600'
                        }`}
                      >
                        {qaReport.overall_status}
                      </p>
                    </div>
                    <div className="rounded-xl border border-slate-200 bg-white p-4 text-center shadow-sm">
                      <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">Word count</p>
                      <p className="mt-1 text-lg font-bold text-slate-900">{qaReport.word_count}</p>
                      <p className="text-[11px] text-slate-400">
                        target: {passageLevel === 1 ? '700–750' : passageLevel === 2 ? '750–850' : '850–900'}
                      </p>
                    </div>
                    <div className="rounded-xl border border-slate-200 bg-white p-4 text-center shadow-sm">
                      <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">Est. C1–C2 vocab</p>
                      <p className="mt-1 text-lg font-bold text-slate-900">{qaReport.estimated_c1_c2_percent}</p>
                    </div>
                  </div>

                  {qaReport.issues.length === 0 ? (
                    <div className="flex items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-sm font-semibold text-emerald-800">
                      <BadgeCheck className="size-4" /> No issues found. The test passed the examiner audit.
                    </div>
                  ) : (
                    <ul className="space-y-2">
                      {qaReport.issues.map((issue, ii) => (
                        <li
                          key={ii}
                          className={`rounded-xl border p-4 ${
                            issue.severity === 'critical'
                              ? 'border-rose-200 bg-rose-50'
                              : 'border-amber-200 bg-amber-50'
                          }`}
                        >
                          <p
                            className={`flex items-center gap-1.5 text-xs font-bold uppercase tracking-wide ${
                              issue.severity === 'critical' ? 'text-rose-700' : 'text-amber-700'
                            }`}
                          >
                            <AlertTriangle className="size-3.5" />
                            {issue.severity}
                            {issue.question_number !== null && (
                              <span className="ml-1 rounded bg-white/70 px-1.5 py-0.5 normal-case">
                                Question {issue.question_number}
                              </span>
                            )}
                          </p>
                          <p className="mt-1.5 text-sm text-slate-800">{issue.reason}</p>
                          {issue.suggested_fix && (
                            <p className="mt-1.5 flex items-start gap-1.5 text-xs text-slate-600">
                              <Lightbulb className="mt-0.5 size-3.5 shrink-0" />
                              {issue.suggested_fix}
                            </p>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              )}

              {/* Gatekeeper actions */}
              <section className="space-y-3 rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
                {canPublish ? (
                  <p className="flex items-center gap-1.5 text-xs font-semibold text-emerald-700">
                    <BadgeCheck className="size-4" /> QA passed — publishing is enabled.
                  </p>
                ) : (
                  <p className="flex items-center gap-1.5 text-xs font-semibold text-rose-700">
                    <AlertTriangle className="size-4" />
                    QA failed with {criticalCount} critical issue{criticalCount === 1 ? '' : 's'} — publishing is
                    disabled until the issues are fixed.
                  </p>
                )}

                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    onClick={() => void handlePublish()}
                    disabled={!canPublish || publishing || fixing}
                    className="h-10 rounded-lg bg-emerald-600 px-4 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-40"
                  >
                    {publishing ? (
                      <LoaderCircle className="mr-1.5 size-3.5 animate-spin" />
                    ) : (
                      <Rocket className="mr-1.5 size-3.5" />
                    )}
                    {publishing ? 'Publishing…' : 'Publish to Database'}
                  </Button>

                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => void handleAutoFix()}
                    disabled={fixing || publishing}
                    className="h-10 rounded-lg border-sky-200 bg-sky-50 px-4 text-xs font-semibold text-sky-700 hover:bg-sky-100 disabled:opacity-40"
                  >
                    {fixing ? (
                      <LoaderCircle className="mr-1.5 size-3.5 animate-spin" />
                    ) : (
                      <Wand2 className="mr-1.5 size-3.5" />
                    )}
                    {fixing ? 'Auto-fixing…' : 'Auto-Fix Issues with AI'}
                  </Button>

                  <Button
                    type="button"
                    variant="outline"
                    onClick={handleLoadIntoForm}
                    disabled={publishing || fixing}
                    className="h-10 rounded-lg border-slate-200 bg-white px-4 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                  >
                    <PenLine className="mr-1.5 size-3.5" />
                    Load into Manual Form to Edit
                  </Button>

                  <Button
                    type="button"
                    variant="ghost"
                    onClick={() => {
                      setGenerated(null)
                      setQaReport(null)
                      setCurrentStep(null)
                      setNotice(null)
                    }}
                    disabled={publishing || fixing}
                    className="h-10 rounded-lg px-4 text-xs font-semibold text-slate-600 hover:bg-slate-100"
                  >
                    <RefreshCcw className="mr-1.5 size-3.5" />
                    Regenerate from scratch
                  </Button>
                </div>
              </section>
            </>
          )}

          {error && (
            <p role="alert" className="rounded-lg border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-sm text-rose-800">
              {error}
            </p>
          )}
          {notice && (
            <p role="status" className="rounded-lg border border-emerald-200 bg-emerald-50 px-3.5 py-2.5 text-sm text-emerald-800">
              {notice}
            </p>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between gap-2 border-t border-slate-100 px-5 py-3">
          <span className="text-xs text-slate-500">
            {generated
              ? 'Publishing saves the passage, question groups, questions, answers and explanations to Supabase.'
              : 'The pipeline runs research → generation → QA audit, then shows everything for review.'}
          </span>
          <Button type="button" variant="outline" onClick={handleClose} className="rounded-lg">
            Close
          </Button>
        </div>
      </div>
    </div>
  )
}
