package main

import (
	"fmt"
	"math/rand/v2"
	"os"
	"strconv"
	"testing"
)

const (
	dstDefaultSeedCount = 200
	dstStepsPerSeed     = 150
	dstSeedBatchSize    = 25
)

func runDSTSeed(t *testing.T, seed uint64, steps int) {
	t.Helper()
	rng := rand.New(rand.NewPCG(seed, seed^0x5a5a5a5a5a5a5a5a))
	header := []byte{byte(rng.IntN(256)), byte(rng.IntN(256)), byte(rng.IntN(256))}
	stream := append(header, generateSeededDSTBytes(seed, steps)...)
	runDSTByteStream(t, seed, false, stream, steps)
}

func TestDSTSimulation(t *testing.T) {
	withDSTStubEditor(t)
	if env := os.Getenv("PI_DST_SEED"); env != "" {
		seed, err := strconv.ParseUint(env, 10, 64)
		if err != nil {
			t.Fatalf("invalid PI_DST_SEED=%q: %v", env, err)
		}
		runDSTSeed(t, seed, dstStepsPerSeed)
		return
	}
	for start := uint64(1); start <= dstDefaultSeedCount; start += dstSeedBatchSize {
		end := start + dstSeedBatchSize - 1
		if end > dstDefaultSeedCount {
			end = dstDefaultSeedCount
		}
		s0, s1 := start, end
		t.Run(fmt.Sprintf("seeds_%d_%d", s0, s1), func(t *testing.T) {
			t.Parallel()
			for s := s0; s <= s1; s++ {
				runDSTSeed(t, s, dstStepsPerSeed)
			}
		})
	}
}
