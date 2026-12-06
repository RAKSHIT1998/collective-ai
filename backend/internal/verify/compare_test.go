package verify

import "testing"

func TestJudge(t *testing.T) {
	cases := []struct {
		name, a, b string
		want       string
	}{
		{"identical", "The capital of France is Paris.", "The capital of France is Paris.", Match},
		{"case and punctuation", "The capital of France is Paris!", "the capital of france is paris", Match},
		{"drifts late", "Paris is the capital of France. It is known for the Eiffel Tower and the Louvre museum.",
			"Paris is the capital of France. It is famous for its cafes, fashion and long history.", Match},
		{"different answer", "Paris is the capital of France and its largest city.",
			"Buy cheap watches online now, limited offer, click here today.", Mismatch},
		{"empty output", "Paris is the capital of France and its largest city.", "", Mismatch},
		{"too short to judge", "Yes.", "No.", Inconclusive},
		{"partial", "one two three four five six seven eight nine ten", "one two three alpha beta gamma delta epsilon zeta eta", Inconclusive},
	}
	for _, c := range cases {
		sim, got := Judge(c.a, c.b)
		if got != c.want {
			t.Errorf("%s: got %s (similarity %.2f), want %s", c.name, got, sim, c.want)
		}
	}
}
