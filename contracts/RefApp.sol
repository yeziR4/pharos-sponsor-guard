// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Stand-in for the challenge's reference application, for rehearsing the boundary
/// script against a self-deployed target: positive integers succeed, zero reverts.
contract RefApp {
    mapping(address => uint256) public total;

    event Submitted(address indexed sender, uint256 amount);

    function submit(uint256 amount) external {
        require(amount > 0, "amount must be positive");
        total[msg.sender] += amount;
        emit Submitted(msg.sender, amount);
    }
}
