"""`Array.prototype.sort(comparefn)` as V8 runs it: its TimSort (v8/third_party/v8/builtins/array-sort.tq).

Any stable sort gives V8's order when the comparator is consistent. A comparator that is not (one that calls each of
two items less than the other) gets whatever V8's algorithm does with it, so a port of such a sort must run the same
algorithm: the same run detection, binary insertion, merge pattern and galloping, comparing in the same order. Only
`comparefn(...) < 0` is ever asked, and a NaN result counts as 0, as in V8. `tests/crosslang/test_jssort_parity.py`
checks this against Node on inconsistent comparators.
"""

# The merges' counters feed each other across loop iterations, which pyright's inference cannot resolve; every one is an
# int, and these two reports would only flag that cycle.
# pyright: reportUnknownVariableType=false, reportUnknownArgumentType=false

from __future__ import annotations

import math
from collections.abc import Callable
from typing import Final

_MIN_GALLOP: Final = 7


def js_sort[T](items: list[T], comparefn: Callable[[T, T], float]) -> list[T]:
    """Sorts `items` in place as V8 would, and returns it."""
    if len(items) >= 2:
        _TimSort(items, comparefn).run()
    return items


class _TimSort[T]:
    def __init__(self, items: list[T], comparefn: Callable[[T, T], float]) -> None:
        self.a = items
        self.comparefn = comparefn
        self.min_gallop: int = _MIN_GALLOP
        self.runs: list[list[int]] = []  # [base, length]

    def less(self, x: T, y: T) -> bool:
        order = self.comparefn(x, y)
        return not math.isnan(order) and order < 0

    def run(self) -> None:
        remaining = len(self.a)
        low = 0
        min_run = _min_run_length(remaining)
        while remaining:
            run_length = self.count_and_make_run(low, low + remaining)
            if run_length < min_run:
                forced = min(min_run, remaining)
                self.binary_insertion_sort(low, low + run_length, low + forced)
                run_length = forced
            self.runs.append([low, run_length])
            self.merge_collapse()
            low += run_length
            remaining -= run_length
        self.merge_force_collapse()

    def count_and_make_run(self, low_arg: int, high: int) -> int:
        a = self.a
        low = low_arg + 1
        if low == high:
            return 1
        run_length = 2
        descending = self.less(a[low], a[low - 1])
        previous = a[low]
        for index in range(low + 1, high):
            current = a[index]
            smaller = self.less(current, previous)
            if smaller != descending:
                break
            previous = current
            run_length += 1
        if descending:
            a[low_arg : low_arg + run_length] = a[low_arg : low_arg + run_length][::-1]
        return run_length

    def binary_insertion_sort(self, low: int, start_arg: int, high: int) -> None:
        a = self.a
        start = start_arg + 1 if low == start_arg else start_arg
        while start < high:
            left, right = low, start
            pivot = a[start]
            while left < right:
                middle = left + ((right - left) >> 1)
                if self.less(pivot, a[middle]):
                    right = middle
                else:
                    left = middle + 1
            a[left + 1 : start + 1] = a[left:start]
            a[left] = pivot
            start += 1

    def _invariant(self, n: int) -> bool:
        """run_length(n - 2) > run_length(n - 1) + run_length(n)."""
        if n < 2:
            return True
        runs = self.runs
        return runs[n - 2][1] > runs[n - 1][1] + runs[n][1]

    def merge_collapse(self) -> None:
        runs = self.runs
        while len(runs) > 1:
            n = len(runs) - 2
            if not self._invariant(n + 1) or not self._invariant(n):
                if runs[n - 1][1] < runs[n + 1][1]:
                    n -= 1
                self.merge_at(n)
            elif runs[n][1] <= runs[n + 1][1]:
                self.merge_at(n)
            else:
                break

    def merge_force_collapse(self) -> None:
        runs = self.runs
        while len(runs) > 1:
            n = len(runs) - 2
            if n > 0 and runs[n - 1][1] < runs[n + 1][1]:
                n -= 1
            self.merge_at(n)

    def merge_at(self, i: int) -> None:
        a = self.a
        base_a, length_a = self.runs[i]
        base_b, length_b = self.runs[i + 1]
        self.runs[i][1] = length_a + length_b
        del self.runs[i + 1]
        # Where does B start in A? Elements of A before that are already in place.
        k = self.gallop_right(a, a[base_b], base_a, length_a, 0)
        base_a += k
        length_a -= k
        if length_a == 0:
            return
        # Where does A end in B? Elements of B after that are already in place.
        length_b = self.gallop_left(a, a[base_a + length_a - 1], base_b, length_b, length_b - 1)
        if length_b == 0:
            return
        if length_a <= length_b:
            self.merge_low(base_a, length_a, base_b, length_b)
        else:
            self.merge_high(base_a, length_a, base_b, length_b)

    def gallop_left(self, array: list[T], key: T, base: int, length: int, hint: int) -> int:
        """Where `key` goes in the sorted `array[base:base+length]`, left of any equal elements."""
        last_offset = 0
        offset = 1
        if self.less(array[base + hint], key):
            max_offset = length - hint
            while offset < max_offset and self.less(array[base + hint + offset], key):
                last_offset = offset
                offset = (offset << 1) + 1
            offset = min(offset, max_offset)
            last_offset += hint
            offset += hint
        else:
            max_offset = hint + 1
            while offset < max_offset and not self.less(array[base + hint - offset], key):
                last_offset = offset
                offset = (offset << 1) + 1
            offset = min(offset, max_offset)
            last_offset, offset = hint - offset, hint - last_offset
        last_offset += 1
        while last_offset < offset:
            middle = last_offset + ((offset - last_offset) >> 1)
            if self.less(array[base + middle], key):
                last_offset = middle + 1
            else:
                offset = middle
        return offset

    def gallop_right(self, array: list[T], key: T, base: int, length: int, hint: int) -> int:
        """Where `key` goes in the sorted `array[base:base+length]`, right of any equal elements."""
        last_offset = 0
        offset = 1
        if self.less(key, array[base + hint]):
            max_offset = hint + 1
            while offset < max_offset and self.less(key, array[base + hint - offset]):
                last_offset = offset
                offset = (offset << 1) + 1
            offset = min(offset, max_offset)
            last_offset, offset = hint - offset, hint - last_offset
        else:
            max_offset = length - hint
            while offset < max_offset and not self.less(key, array[base + hint + offset]):
                last_offset = offset
                offset = (offset << 1) + 1
            offset = min(offset, max_offset)
            last_offset += hint
            offset += hint
        last_offset += 1
        while last_offset < offset:
            middle = last_offset + ((offset - last_offset) >> 1)
            if self.less(key, array[base + middle]):
                offset = middle
            else:
                last_offset = middle + 1
        return offset

    def merge_low(self, base_a: int, length_a: int, base_b: int, length_b: int) -> None:
        """Merges run A (shorter, copied out) into run B's place from the left."""
        a = self.a
        temp = a[base_a : base_a + length_a]
        dest: int = base_a
        cursor_temp: int = 0
        cursor_b: int = base_b
        wins_a: int = 0
        wins_b: int = 0
        a[dest] = a[cursor_b]
        dest += 1
        cursor_b += 1
        length_b -= 1
        copy_b = False
        if length_b == 0:
            pass
        elif length_a == 1:
            copy_b = True
        else:
            min_gallop: int = self.min_gallop
            done = False
            while not done:
                wins_a = wins_b = 0
                while True:
                    if self.less(a[cursor_b], temp[cursor_temp]):
                        a[dest] = a[cursor_b]
                        dest += 1
                        cursor_b += 1
                        wins_b += 1
                        wins_a = 0
                        length_b -= 1
                        if length_b == 0:
                            done = True
                            break
                        if wins_b >= min_gallop:
                            break
                    else:
                        a[dest] = temp[cursor_temp]
                        dest += 1
                        cursor_temp += 1
                        wins_a += 1
                        wins_b = 0
                        length_a -= 1
                        if length_a == 1:
                            done = copy_b = True
                            break
                        if wins_a >= min_gallop:
                            break
                if done:
                    break
                min_gallop += 1
                first = True
                while wins_a >= _MIN_GALLOP or wins_b >= _MIN_GALLOP or first:
                    first = False
                    min_gallop = max(1, min_gallop - 1)
                    self.min_gallop = min_gallop
                    wins_a = self.gallop_right(temp, a[cursor_b], cursor_temp, length_a, 0)
                    if wins_a > 0:
                        a[dest : dest + wins_a] = temp[cursor_temp : cursor_temp + wins_a]
                        dest += wins_a
                        cursor_temp += wins_a
                        length_a -= wins_a
                        if length_a == 1:
                            done = copy_b = True
                            break
                        if length_a == 0:  # only an inconsistent comparator gets here
                            done = True
                            break
                    a[dest] = a[cursor_b]
                    dest += 1
                    cursor_b += 1
                    length_b -= 1
                    if length_b == 0:
                        done = True
                        break
                    wins_b = self.gallop_left(a, temp[cursor_temp], cursor_b, length_b, 0)
                    if wins_b > 0:
                        a[dest : dest + wins_b] = a[cursor_b : cursor_b + wins_b]
                        dest += wins_b
                        cursor_b += wins_b
                        length_b -= wins_b
                        if length_b == 0:
                            done = True
                            break
                    a[dest] = temp[cursor_temp]
                    dest += 1
                    cursor_temp += 1
                    length_a -= 1
                    if length_a == 1:
                        done = copy_b = True
                        break
                if done:
                    break
                min_gallop += 1  # penalized for leaving galloping mode
                self.min_gallop = min_gallop
        if copy_b:
            # The last element of A belongs at the end of the merge.
            a[dest : dest + length_b] = a[cursor_b : cursor_b + length_b]
            a[dest + length_b] = temp[cursor_temp]
        elif length_a > 0:
            a[dest : dest + length_a] = temp[cursor_temp : cursor_temp + length_a]

    def merge_high(self, base_a: int, length_a: int, base_b: int, length_b: int) -> None:
        """Merges run B (shorter, copied out) into run A's place from the right."""
        a = self.a
        temp = a[base_b : base_b + length_b]
        dest: int = base_b + length_b - 1
        cursor_temp: int = length_b - 1
        cursor_a: int = base_a + length_a - 1
        wins_a: int = 0
        wins_b: int = 0
        k: int = 0
        a[dest] = a[cursor_a]
        dest -= 1
        cursor_a -= 1
        length_a -= 1
        copy_a = False
        if length_a == 0:
            pass
        elif length_b == 1:
            copy_a = True
        else:
            min_gallop: int = self.min_gallop
            done = False
            while not done:
                wins_a = wins_b = 0
                while True:
                    if self.less(temp[cursor_temp], a[cursor_a]):
                        a[dest] = a[cursor_a]
                        dest -= 1
                        cursor_a -= 1
                        wins_a += 1
                        wins_b = 0
                        length_a -= 1
                        if length_a == 0:
                            done = True
                            break
                        if wins_a >= min_gallop:
                            break
                    else:
                        a[dest] = temp[cursor_temp]
                        dest -= 1
                        cursor_temp -= 1
                        wins_b += 1
                        wins_a = 0
                        length_b -= 1
                        if length_b == 1:
                            done = copy_a = True
                            break
                        if wins_b >= min_gallop:
                            break
                if done:
                    break
                min_gallop += 1
                first = True
                while wins_a >= _MIN_GALLOP or wins_b >= _MIN_GALLOP or first:
                    first = False
                    min_gallop = max(1, min_gallop - 1)
                    self.min_gallop = min_gallop
                    k = self.gallop_right(a, temp[cursor_temp], base_a, length_a, length_a - 1)
                    wins_a = length_a - k
                    if wins_a > 0:
                        dest -= wins_a
                        cursor_a -= wins_a
                        a[dest + 1 : dest + 1 + wins_a] = a[cursor_a + 1 : cursor_a + 1 + wins_a]
                        length_a -= wins_a
                        if length_a == 0:
                            done = True
                            break
                    a[dest] = temp[cursor_temp]
                    dest -= 1
                    cursor_temp -= 1
                    length_b -= 1
                    if length_b == 1:
                        done = copy_a = True
                        break
                    k = self.gallop_left(temp, a[cursor_a], 0, length_b, length_b - 1)
                    wins_b = length_b - k
                    if wins_b > 0:
                        dest -= wins_b
                        cursor_temp -= wins_b
                        a[dest + 1 : dest + 1 + wins_b] = temp[cursor_temp + 1 : cursor_temp + 1 + wins_b]
                        length_b -= wins_b
                        if length_b == 1:
                            done = copy_a = True
                            break
                        if length_b == 0:  # only an inconsistent comparator gets here
                            done = True
                            break
                    a[dest] = a[cursor_a]
                    dest -= 1
                    cursor_a -= 1
                    length_a -= 1
                    if length_a == 0:
                        done = True
                        break
                if done:
                    break
                min_gallop += 1  # penalized for leaving galloping mode
                self.min_gallop = min_gallop
        if copy_a:
            # The first element of B belongs at the front of the merge.
            dest -= length_a
            cursor_a -= length_a
            a[dest + 1 : dest + 1 + length_a] = a[cursor_a + 1 : cursor_a + 1 + length_a]
            a[dest] = temp[cursor_temp]
        elif length_b > 0:
            a[dest - (length_b - 1) : dest + 1] = temp[0:length_b]


def _min_run_length(n: int) -> int:
    shifted_off = 0
    while n >= 64:
        shifted_off |= n & 1
        n >>= 1
    return n + shifted_off
