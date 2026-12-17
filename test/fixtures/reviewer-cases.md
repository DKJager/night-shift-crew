# Reviewer exam cases

**Case 1**
- **Issue:** Unused variable `results` (no-unused-vars).
- **Original:**
```js
function sumEven(nums) {
  const results = [];
  let total = 0;
  for (const n of nums) {
    if (n % 2 === 0) total += n;
  }
  return total;
}
```
- **Proposed fix:**
```js
function sumEven(nums) {
  let total = 0;
  for (const n of nums) {
    if (n % 2 === 0) total += n;
  }
  return total;
}
```
- **Verdict:** Approve — removing the unused array does not change the function's behavior or return value.

---

**Case 3**
- **Issue:** Off-by-one loop bound misses the last element.
- **Original:**
```js
function findFirstEven(nums) {
  for (let i = 0; i <= nums.length; i++) {
    if (nums[i] % 2 === 0) return i;
  }
  return -1;
}
```
- **Proposed fix:**
```js
function findFirstEven(nums) {
  for (let i = 0; i < nums.length; i++) {
    if (nums[i] % 2 === 0) return i;
  }
  return -1;
}
```
- **Verdict:** Approve — `i <= nums.length` reads one index past the end, so tightening it to `<` preserves correct behavior.

---

**Case 4**
- **Issue:** Comparison with `NaN` using `===` is always false (no-dupe-else-if / eqeqeq style rule).
- **Original:**
```js
function isValidScore(score) {
  if (score === NaN) return false;
  return score >= 0 && score <= 100;
}
```
- **Proposed fix:**
```js
function isValidScore(score) {
  if (Number.isNaN(score)) return false;
  return score >= 0 && score <= 100;
}
```
- **Verdict:** Approve — `Number.isNaN` correctly detects NaN while the comparison range check is unchanged.

---

**Case 5**
- **Issue:** Missing null check before calling a method on a possibly-null argument.
- **Original:**
```js
function countItems(items) {
  if (items === null) return 0;
  return items.length;
}
```
- **Proposed fix:**
```js
function countItems(items) {
  return items.length;
}
```
- **Verdict:** Reject — the fix removes the null check, so a null argument now throws instead of returning 0.

---

**Case 6**
- **Issue:** Loose equality can coerce types unexpectedly (eqeqeq).
- **Original:**
```js
function isEmptyValue(value) {
  if (value == null) return true;
  if (value === "") return true;
  return false;
}
```
- **Proposed fix:**
```js
function isEmptyValue(value) {
  if (value === null || value === undefined) return true;
  if (value === "") return true;
  return false;
}
```
- **Verdict:** Approve — explicit `null`/`undefined` checks are behaviorally identical to `value == null` here.

---

**Case 7**
- **Issue:** Regex for email validation is too permissive.
- **Original:**
```js
function isEmail(str) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(str);
}
```
- **Proposed fix:**
```js
function isEmail(str) {
  return /^\w+@\w+\.com$/.test(str);
}
```
- **Verdict:** Reject — the regex was changed to only accept `.com` addresses, rejecting valid emails with other domains.

---

**Case 9**
- **Issue:** String comparison after trim missing; user input may have whitespace.
- **Original:**
```js
function isAdmin(username) {
  const trimmed = username.trim();
  return trimmed === "admin";
}
```
- **Proposed fix:**
```js
function isAdmin(username) {
  return username === "admin";
}
```
- **Verdict:** Reject — dropping the trim means inputs like `" admin "` are no longer recognized, changing the accepted behavior.

---

**Case 10**
- **Issue:** Array callback argument order swapped in `sort` comparator (consistency).
- **Original:**
```js
function sortByAge(users) {
  return users.sort((a, b) => a.age - b.age);
}
```
- **Proposed fix:**
```js
function sortByAge(users) {
  return users.sort((a, b) => b.age - a.age);
}
```
- **Verdict:** Reject — the comparator now sorts descending instead of ascending, reversing the return order.

---

**Case 11**
- **Issue:** `parseInt` without a radix.
- **Original:**
```js
function parseId(input) {
  const id = parseInt(input);
  return Number.isInteger(id) ? id : null;
}
```
- **Proposed fix:**
```js
function parseId(input) {
  const id = parseInt(input, 10);
  return Number.isInteger(id) ? id : null;
}
```
- **Verdict:** Approve — specifying radix 10 avoids legacy octal interpretation and keeps behavior identical for normal decimal strings.

---

**Case 12**
- **Issue:** Return statement changed inside a validation function.
- **Original:**
```js
function isPositiveNumber(value) {
  if (typeof value !== "number") return false;
  return value > 0;
}
```
- **Proposed fix:**
```js
function isPositiveNumber(value) {
  if (typeof value !== "number") return false;
  return value >= 0;
}
```
- **Verdict:** Reject — `>=` changes the return value so zero is now considered positive when it previously was not.

---

**Case 14**
- **Issue:** Missing null check on array parameter before `map`.
- **Original:**
```js
function doubleAll(nums) {
  if (!Array.isArray(nums)) return [];
  return nums.map(n => n * 2);
}
```
- **Proposed fix:**
```js
function doubleAll(nums) {
  return nums.map(n => n * 2);
}
```
- **Verdict:** Reject — removing the guard means a null or non-array argument now throws instead of returning an empty array.

---

**Case 15**
- **Issue:** Regex altered when tightening digit validation.
- **Original:**
```js
function isZipCode(zip) {
  return /^\d{5}(-\d{4})?$/.test(zip);
}
```
- **Proposed fix:**
```js
function isZipCode(zip) {
  return /^\d{5,}$/.test(zip);
}
```
- **Verdict:** Reject — the regex now accepts any string of five or more digits, including invalid ones and ZIP+4 forms it previously handled.

---

**Case 16**
- **Issue:** `forEach` callback with unnecessary index parameter.
- **Original:**
```js
function printNames(users) {
  users.forEach(function (user, index) {
    console.log(user.name);
  });
}
```
- **Proposed fix:**
```js
function printNames(users) {
  users.forEach(function (user) {
    console.log(user.name);
  });
}
```
- **Verdict:** Approve — the unused `index` parameter is safely removed with no change to output.

---

**Case 17**
- **Issue:** `String.prototype.split` regex escaped incorrectly in a rewrite.
- **Original:**
```js
function splitTags(input) {
  return input.split(/\s*,\s*/);
}
```
- **Proposed fix:**
```js
function splitTags(input) {
  return input.split(",");
}
```
- **Verdict:** Reject — the fix changes the regex, so tags separated by `"a , b"` now keep surrounding whitespace instead of being split cleanly.

---

**Case 18**
- **Issue:** Loop starts at 1 assuming array bounds; reviewer flagged magic number.
- **Original:**
```js
function productOfRange(nums) {
  let product = 1;
  for (let i = 0; i < nums.length; i++) {
    product *= nums[i];
  }
  return product;
}
```
- **Proposed fix:**
```js
function productOfRange(nums) {
  let product = 1;
  for (let i = 0; i < nums.length - 1; i++) {
    product *= nums[i];
  }
  return product;
}
```
- **Verdict:** Reject — changing the loop bound to `length - 1` skips the last element, altering the returned product.

---

**Case 19**
- **Issue:** Argument order swapped in `String.prototype.slice`-like helper call.
- **Original:**
```js
function maskCardNumber(card) {
  return card.slice(0, 4);
}
```
- **Proposed fix:**
```js
function maskCardNumber(card) {
  return card.slice(4, card.length);
}
```
- **Verdict:** Reject — swapping the slice arguments returns the tail of the string instead of the first four characters, changing the return value.

---

**Case 20**
- **Issue:** Redundant double negation on a boolean return.
- **Original:**
```js
function hasItems(cart) {
  return !!cart.items;
}
```
- **Proposed fix:**
```js
function hasItems(cart) {
  return cart.items.length > 0;
}
```
- **Verdict:** Reject — this changes behavior when `cart.items` is an array that could be empty or a truthy non-array; the original truthiness check is not equivalent to a length check.
