/**
 * The questions an interviewer can put to a room.
 *
 * On the server and not under src/, unlike the language list: the candidate's
 * browser is sent the one question that was chosen and never the rest. A bank
 * in the bundle would be a bank anybody could read before their interview.
 *
 * A question is either one of these, named by its id, or the interviewer's
 * own: a title and a prompt, tidied but never cut, and shown as plain text.
 *
 * `starters` is what the editor opens with for a language, in place of that
 * language's ordinary starter. There is one for each language that can be run,
 * and each prints its answer to at least the first example, so pressing Run on
 * an untouched question shows what a wrong answer looks like rather than
 * nothing.
 *
 * `topic` is for the interviewer choosing. It names the approach as often as
 * the subject ("Two pointers"), so it is in the list and not in what a room is
 * sent.
 */

const { MAX_QUESTION_TITLE, MAX_QUESTION_PROMPT } = require('./src/limits');

/** A block of text as it is indented in this file, without that indentation. */
function text(block) {
  const lines = block.replace(/^\n/, '').replace(/\n[ \t]*$/, '').split('\n');
  const indent = Math.min(...lines.filter((line) => line.trim()).map((line) => line.match(/^ */)[0].length));
  return lines.map((line) => line.slice(indent)).join('\n');
}

const code = (block) => `${text(block)}\n`;

/**
 * A prompt. Its paragraphs are wrapped in this file to fit this file, and the
 * panel they are shown in is another width, so each paragraph becomes one
 * line for the browser to wrap. A paragraph with an indented line in it is an
 * example, laid out by hand, and is left exactly as it is.
 */
const prose = (block) =>
  text(block)
    .split(/\n{2,}/)
    .map((paragraph) => (/^ /m.test(paragraph) ? paragraph : paragraph.replace(/\n/g, ' ')))
    .join('\n\n');

const BANK = [
  {
    id: 'pair-sum',
    title: 'Pair with a target sum',
    difficulty: 'easy',
    topic: 'Arrays, hashing',
    prompt: prose(`
      Given a list of integers and a target, return the positions of two
      different elements that add up to the target. If no such pair exists,
      return an empty list.

      Example
        numbers = [2, 7, 11, 15], target = 9
        answer  = [0, 1]          (2 + 7)

      Each input has at most one answer. Positions count from zero.

      Follow-up: can it be done in one pass over the list?
    `),
    starters: {
      javascript: code(`
        // Pair with a target sum

        function pairSum(numbers, target) {
          return [];
        }

        console.log(pairSum([2, 7, 11, 15], 9)); // [0, 1]
      `),
      python: code(`
        # Pair with a target sum

        def pair_sum(numbers, target):
            return []


        print(pair_sum([2, 7, 11, 15], 9))  # [0, 1]
      `),
    },
  },
  {
    id: 'balanced-brackets',
    title: 'Balanced brackets',
    difficulty: 'easy',
    topic: 'Stacks',
    prompt: prose(`
      A string contains only the characters ( ) [ ] { }.

      Return true if every opening bracket is closed by a bracket of the same
      kind, in the right order, and false otherwise.

      Examples
        "([]{})"  ->  true
        "(]"      ->  false
        "(()"     ->  false
        ""        ->  true
    `),
    starters: {
      javascript: code(`
        // Balanced brackets

        function isBalanced(text) {
          return false;
        }

        console.log(isBalanced('([]{})')); // true
        console.log(isBalanced('(]')); // false
      `),
      python: code(`
        # Balanced brackets

        def is_balanced(text):
            return False


        print(is_balanced("([]{})"))  # True
        print(is_balanced("(]"))  # False
      `),
    },
  },
  {
    id: 'merge-sorted',
    title: 'Merge two sorted lists',
    difficulty: 'easy',
    topic: 'Two pointers',
    prompt: prose(`
      Two lists of integers are each sorted in ascending order. Return one
      sorted list holding every element of both.

      Do not call a sort function.

      Example
        first  = [1, 4, 9]
        second = [2, 3, 10]
        answer = [1, 2, 3, 4, 9, 10]

      Follow-up: what is the running time, and can it be better?
    `),
    starters: {
      javascript: code(`
        // Merge two sorted lists

        function mergeSorted(first, second) {
          return [];
        }

        console.log(mergeSorted([1, 4, 9], [2, 3, 10])); // [1, 2, 3, 4, 9, 10]
      `),
      python: code(`
        # Merge two sorted lists

        def merge_sorted(first, second):
            return []


        print(merge_sorted([1, 4, 9], [2, 3, 10]))  # [1, 2, 3, 4, 9, 10]
      `),
    },
  },
  {
    id: 'group-anagrams',
    title: 'Group the anagrams',
    difficulty: 'medium',
    topic: 'Hashing, strings',
    prompt: prose(`
      Given a list of lowercase words, group together the words that are
      anagrams of one another: the same letters, the same number of times, in
      any order.

      Return a list of groups. The order of the groups, and of the words
      inside a group, does not matter.

      Example
        words  = ["listen", "silent", "cat", "enlist", "act", "dog"]
        answer = [["listen", "silent", "enlist"], ["cat", "act"], ["dog"]]

      Follow-up: what is the cost in terms of the number of words and the
      length of the longest one?
    `),
    starters: {
      javascript: code(`
        // Group the anagrams

        function groupAnagrams(words) {
          return [];
        }

        console.log(groupAnagrams(['listen', 'silent', 'cat', 'enlist', 'act', 'dog']));
        // [["listen","silent","enlist"],["cat","act"],["dog"]]
      `),
      python: code(`
        # Group the anagrams

        def group_anagrams(words):
            return []


        print(group_anagrams(["listen", "silent", "cat", "enlist", "act", "dog"]))
        # [['listen', 'silent', 'enlist'], ['cat', 'act'], ['dog']]
      `),
    },
  },
  {
    id: 'longest-distinct-run',
    title: 'Longest stretch without a repeat',
    difficulty: 'medium',
    topic: 'Sliding window',
    prompt: prose(`
      Given a string, return the length of its longest substring in which no
      character appears twice.

      A substring is a run of neighbouring characters, not a selection of them.

      Examples
        "abcabcbb"  ->  3    ("abc")
        "bbbb"      ->  1    ("b")
        "pwwkew"    ->  3    ("wke")
        ""          ->  0

      Aim for one pass over the string.
    `),
    starters: {
      javascript: code(`
        // Longest stretch without a repeat

        function longestDistinctRun(text) {
          return 0;
        }

        console.log(longestDistinctRun('abcabcbb')); // 3
        console.log(longestDistinctRun('pwwkew')); // 3
      `),
      python: code(`
        # Longest stretch without a repeat

        def longest_distinct_run(text):
            return 0


        print(longest_distinct_run("abcabcbb"))  # 3
        print(longest_distinct_run("pwwkew"))  # 3
      `),
    },
  },
  {
    id: 'merge-intervals',
    title: 'Merge overlapping intervals',
    difficulty: 'medium',
    topic: 'Sorting',
    prompt: prose(`
      Each interval is a pair [start, end] with start <= end. Given a list of
      them in no particular order, merge every set of intervals that overlap
      and return the result sorted by start.

      Intervals that only touch, such as [1, 3] and [3, 5], count as
      overlapping.

      Example
        intervals = [[1, 3], [8, 10], [2, 6], [15, 18]]
        answer    = [[1, 6], [8, 10], [15, 18]]
    `),
    starters: {
      javascript: code(`
        // Merge overlapping intervals

        function mergeIntervals(intervals) {
          return [];
        }

        console.log(mergeIntervals([[1, 3], [8, 10], [2, 6], [15, 18]]));
        // [[1,6],[8,10],[15,18]]
      `),
      python: code(`
        # Merge overlapping intervals

        def merge_intervals(intervals):
            return []


        print(merge_intervals([[1, 3], [8, 10], [2, 6], [15, 18]]))
        # [[1, 6], [8, 10], [15, 18]]
      `),
    },
  },
  {
    id: 'top-k-words',
    title: 'The k most frequent words',
    difficulty: 'medium',
    topic: 'Counting, heaps',
    prompt: prose(`
      Given a list of words and a number k, return the k words that appear
      most often, the most frequent first.

      Words that appear equally often are ordered alphabetically.

      Example
        words  = ["the", "day", "is", "sunny", "the", "the", "sunny", "is", "is"]
        k      = 2
        answer = ["is", "the"]     (three times each; "is" sorts first)

      Follow-up: the list has a hundred million words and k is ten. What
      changes?
    `),
    starters: {
      javascript: code(`
        // The k most frequent words

        function topWords(words, k) {
          return [];
        }

        console.log(topWords(['the', 'day', 'is', 'sunny', 'the', 'the', 'sunny', 'is', 'is'], 2));
        // ["is","the"]
      `),
      python: code(`
        # The k most frequent words

        def top_words(words, k):
            return []


        print(top_words(["the", "day", "is", "sunny", "the", "the", "sunny", "is", "is"], 2))
        # ['is', 'the']
      `),
    },
  },
  {
    id: 'count-islands',
    title: 'Count the islands',
    difficulty: 'medium',
    topic: 'Grids, graph search',
    prompt: prose(`
      A grid holds 1 for land and 0 for water. An island is a group of land
      cells joined to one another up, down, left or right. Diagonals do not
      join.

      Return the number of islands.

      Example
        1 1 0 0 0
        1 1 0 0 0
        0 0 1 0 0
        0 0 0 1 1

        answer = 3

      You may change the grid if that helps. Say so if you do.
    `),
    starters: {
      javascript: code(`
        // Count the islands

        function countIslands(grid) {
          return 0;
        }

        console.log(
          countIslands([
            [1, 1, 0, 0, 0],
            [1, 1, 0, 0, 0],
            [0, 0, 1, 0, 0],
            [0, 0, 0, 1, 1],
          ])
        ); // 3
      `),
      python: code(`
        # Count the islands

        def count_islands(grid):
            return 0


        print(count_islands([
            [1, 1, 0, 0, 0],
            [1, 1, 0, 0, 0],
            [0, 0, 1, 0, 0],
            [0, 0, 0, 1, 1],
        ]))  # 3
      `),
    },
  },
  {
    id: 'rate-limiter',
    title: 'A sliding-window rate limiter',
    difficulty: 'medium',
    topic: 'Design, queues',
    prompt: prose(`
      Build a rate limiter that allows each user at most limit requests in
      any window of windowSeconds seconds.

      allow(user, time) is called once per request, with times in seconds that
      never go backwards. It returns true if the request may go ahead: that is,
      if fewer than limit of that user's requests were allowed at a time
      later than time - windowSeconds. A request that is refused does not count
      against the user.

      Example, with limit = 3 and windowSeconds = 10
        allow("ana", 1)   ->  true
        allow("ana", 2)   ->  true
        allow("ana", 3)   ->  true
        allow("ana", 4)   ->  false
        allow("ben", 4)   ->  true
        allow("ana", 11)  ->  true     (the request at 1 has aged out)

      Follow-up: what does this cost in memory with a million users?
    `),
    starters: {
      javascript: code(`
        // A sliding-window rate limiter

        class RateLimiter {
          constructor(limit, windowSeconds) {
            this.limit = limit;
            this.windowSeconds = windowSeconds;
          }

          allow(user, time) {
            return true;
          }
        }

        const limiter = new RateLimiter(3, 10);
        for (const [user, time] of [['ana', 1], ['ana', 2], ['ana', 3], ['ana', 4], ['ben', 4], ['ana', 11]]) {
          console.log(user, time, limiter.allow(user, time));
        }
        // true, true, true, false, true, true
      `),
      python: code(`
        # A sliding-window rate limiter

        class RateLimiter:
            def __init__(self, limit, window_seconds):
                self.limit = limit
                self.window_seconds = window_seconds

            def allow(self, user, time):
                return True


        limiter = RateLimiter(3, 10)
        for user, time in [("ana", 1), ("ana", 2), ("ana", 3), ("ana", 4), ("ben", 4), ("ana", 11)]:
            print(user, time, limiter.allow(user, time))
        # True, True, True, False, True, True
      `),
    },
  },
  {
    id: 'lru-cache',
    title: 'A least-recently-used cache',
    difficulty: 'hard',
    topic: 'Design, linked lists',
    prompt: prose(`
      Build a cache that holds at most capacity entries.

      get(key) returns the value stored for the key, or -1 if there is none.
      put(key, value) stores the value, replacing any the key already had.

      When a put would take the cache past its capacity, the entry that was
      used least recently is removed first. Both get and put count as using an
      entry.

      Example, with capacity = 2
        put(1, 10)
        put(2, 20)
        get(1)      ->  10
        put(3, 30)             (removes key 2)
        get(2)      ->  -1
        get(3)      ->  30

      Both operations should take constant time on average.
    `),
    starters: {
      javascript: code(`
        // A least-recently-used cache

        class LRUCache {
          constructor(capacity) {
            this.capacity = capacity;
          }

          get(key) {
            return -1;
          }

          put(key, value) {}
        }

        const cache = new LRUCache(2);
        cache.put(1, 10);
        cache.put(2, 20);
        console.log(cache.get(1)); // 10
        cache.put(3, 30);
        console.log(cache.get(2)); // -1
        console.log(cache.get(3)); // 30
      `),
      python: code(`
        # A least-recently-used cache

        class LRUCache:
            def __init__(self, capacity):
                self.capacity = capacity

            def get(self, key):
                return -1

            def put(self, key, value):
                pass


        cache = LRUCache(2)
        cache.put(1, 10)
        cache.put(2, 20)
        print(cache.get(1))  # 10
        cache.put(3, 30)
        print(cache.get(2))  # -1
        print(cache.get(3))  # 30
      `),
    },
  },
];

const AS_PUT = new Map(BANK.map(({ topic, ...put }) => [put.id, put]));

/** Every question in the bank, whole. For the interviewer only. */
const list = () => BANK;

/** A NUL, or half of a surrogate pair: what a string can hold and text cannot. */
const NOT_TEXT = /\u0000|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/**
 * What is worth keeping of a choice of question, or null if it is not one.
 *
 * The choice arrives from a browser, and later comes back from the store, so
 * it is checked the same way both times. A question from the bank is kept as
 * its id alone, so that correcting the bank corrects every interview that used
 * it. The interviewer's own has its spacing tidied and is otherwise kept, within
 * the limits: too long is refused rather than cut, because half a question is a
 * different question.
 *
 * Tidied also of what is not text. The database refuses a record with any of
 * it in, so a question that had some would be put to the room and then fail
 * to be kept every time it was written.
 */
function choice(input) {
  if (input === null || typeof input !== 'object') return null;
  if (typeof input.id === 'string') return AS_PUT.has(input.id) ? { id: input.id } : null;

  if (typeof input.title !== 'string' || typeof input.prompt !== 'string') return null;
  const title = input.title.replace(NOT_TEXT, '').replace(/\s+/g, ' ').trim();
  const prompt = input.prompt.replace(NOT_TEXT, '').replace(/\r\n?/g, '\n').trim();
  if (title.length === 0 || title.length > MAX_QUESTION_TITLE) return null;
  if (prompt.length === 0 || prompt.length > MAX_QUESTION_PROMPT) return null;
  return { title, prompt };
}

/** The question a kept choice stands for, as a room is sent it, or null. */
function resolve(kept) {
  if (!kept) return null;
  return kept.id ? AS_PUT.get(kept.id) ?? null : kept;
}

module.exports = { list, choice, resolve };
