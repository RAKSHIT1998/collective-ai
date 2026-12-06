// Package verify compares a worker's answer with a second worker's answer
// to the same deterministic (temperature 0) request.
//
// Identical models decoding greedily usually agree word for word, but not
// always: different hardware (CPU, Metal, OpenCL) rounds differently and
// the texts can drift apart after a while. So the comparison is graded, and
// only answers that share almost nothing count as a mismatch.
package verify

import (
	"strings"
	"unicode"
)

// Verdicts.
const (
	Match        = "match"
	Mismatch     = "mismatch"
	Inconclusive = "inconclusive"
)

// Thresholds on Similarity. Between them the result is inconclusive.
const (
	MatchAt    = 0.5
	MismatchAt = 0.2
	// MinWords: answers shorter than this (both) are too short to judge,
	// unless they are identical.
	MinWords = 4
)

func words(s string) []string {
	return strings.FieldsFunc(strings.ToLower(s), func(r rune) bool { return !unicode.IsLetter(r) && !unicode.IsNumber(r) })
}

// Similarity in [0, 1]: the larger of the shared leading run of words
// (greedy decodes agree from the start, then may drift) and the overlap of
// the two bags of words (Dice coefficient), which tolerates drift.
func Similarity(a, b string) float64 {
	wa, wb := words(a), words(b)
	if len(wa) == 0 && len(wb) == 0 {
		return 1
	}
	if len(wa) == 0 || len(wb) == 0 {
		return 0
	}
	prefix := 0
	for prefix < len(wa) && prefix < len(wb) && wa[prefix] == wb[prefix] {
		prefix++
	}
	pre := 2 * float64(prefix) / float64(len(wa)+len(wb))
	counts := map[string]int{}
	for _, w := range wa {
		counts[w]++
	}
	shared := 0
	for _, w := range wb {
		if counts[w] > 0 {
			counts[w]--
			shared++
		}
	}
	dice := 2 * float64(shared) / float64(len(wa)+len(wb))
	return max(pre, dice)
}

// Judge returns the similarity and the verdict for two answers.
func Judge(original, check string) (float64, string) {
	sim := Similarity(original, check)
	if strings.TrimSpace(original) == strings.TrimSpace(check) {
		return 1, Match
	}
	if len(words(original)) < MinWords && len(words(check)) < MinWords {
		return sim, Inconclusive
	}
	switch {
	case sim >= MatchAt:
		return sim, Match
	case sim < MismatchAt:
		return sim, Mismatch
	}
	return sim, Inconclusive
}
