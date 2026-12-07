Feature: Shopping Cart

  Background:
    Given the user is on the catalog page

  Scenario: Add item to cart
    When the user clicks "Add to Cart" on "Widget"
    Then the cart badge shows "1"

  Scenario Outline: Apply coupon code
    When the user applies coupon "<code>"
    Then the discount is "<discount>"

    Examples:
      | code   | discount |
      | SAVE10 | 10%      |
      | SAVE20 | 20%      |
